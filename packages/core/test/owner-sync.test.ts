import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { claimRuntimeOwner, releaseRuntimeOwner, getRunningOwner } from '../src/runtime-pid.js';
import { requestOwnerSync, runOwnerOrStandalone, serveOwnerSync } from '../src/owner-sync.js';
import { createLocalApiApp } from '../src/server/local-api.js';
import { BucketStore } from '../src/server/state.js';
import { syncSummary } from '../src/sync/index.js';
import type { TudConfig } from '../src/types.js';

const row = { source: 'codex', bucketsWritten: 1, filesProcessed: 1, eventsParsed: 1, writtenBuckets: [] };

test('two competing live processes cannot both claim a directory', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-race-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = new URL('../src/runtime-pid.js', import.meta.url).href;
  const children = [1, 2].map(() => spawn(process.execPath, ['--input-type=module', '-e',
    'import {claimRuntimeOwner} from ' + JSON.stringify(entry) + '; const r = await claimRuntimeOwner(process.argv[1]); console.log(r.role); setTimeout(()=>{},15000)', dir]));
  try {
    const roles = await Promise.all(children.map(async child => String((await once(child.stdout, 'data'))[0]).trim()));
    assert.deepEqual([...roles].sort(), ['observer', 'owner']);
    await releaseRuntimeOwner(dir, children[roles.indexOf('observer')]!.pid!);
    assert.equal((await getRunningOwner(dir))?.pid, children[roles.indexOf('owner')]!.pid);
  } finally { for (const child of children) child.kill(); }
});

for (const kind of ['cli', 'desktop'] as const) test(kind + ' owner receives targeted sync and range, with no standalone retry', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-forward-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let fallback = 0;
  const local = async () => { fallback++; return []; };
  await runOwnerOrStandalone(dir, 'codex', local);
  await claimRuntimeOwner(dir, { kind });
  const app = createLocalApiApp({
    dataDir: dir, bucketStore: new BucketStore(), getConfig: () => ({ statsSince: '2020-01-01' } as TudConfig),
    runSyncViaRunner: async (_, source) => [{ ...row, source: source!, sessionError: 'session unavailable' }],
  });
  const close = await serveOwnerSync(dir, app);
  try {
    const results = await runOwnerOrStandalone(dir, 'claude', local);
    assert.equal(results[0]?.source, 'claude');
    assert.equal(syncSummary(results).status, 'partial');
    assert.equal((await requestOwnerSync(dir, { days: 7, custom: false })).expanded, false);
    await assert.rejects(runOwnerOrStandalone(dir, 'bogus', local), /Owner sync failed/);
    assert.equal(fallback, 1);
  } finally { close(); }
});

test('failed, partial and benign skipped results remain distinct', () => {
  const failed = { ...row, bucketsWritten: 0, skipped: true, error: 'database read failed' };
  assert.equal(syncSummary([failed]).ok, false);
  assert.equal(syncSummary([failed]).status, 'failed');
  assert.equal(syncSummary([row, failed]).status, 'partial');
  assert.equal(syncSummary([{ ...failed, skipReason: 'absent' }]).status, 'skipped');
  assert.equal(syncSummary([{ ...row, sessionError: 'permission denied' }]).ok, false);
});
