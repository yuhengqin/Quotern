import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { createDataBackup, restoreDataBackup } from '../src/backup.js';
import { resetCursorCookieCache } from '../src/parsers/cursor.js';
import { clearCursors, loadCursors, resetCursorsCache } from '../src/queue/index.js';
import { syncCursor } from '../src/sync/index.js';
import { compareUsageHistory, readUsageTrace } from '../src/usage-history.js';
import { rebuildUsageHistory } from '../src/usage-rebuild.js';

const header = 'Date,Model,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output Tokens,Total Tokens,Cost\n';
const first = '2026-07-01T00:00:00Z,alpha,10,10,0,0,10,1\n';
const second = '2026-07-01T00:30:00Z,beta,20,20,0,0,20,2\n';
const since = '2026-01-01T00:00:00.000Z';
const trace = (dir: string) => readUsageTrace(dir, { all: true }, { now: new Date('2026-10-01') });

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'quotern-snapshot-'));
  const dataDir = join(home, 'data');
  const db = join(home, 'test.db');
  const env = { HOME: home, USERPROFILE: home, CURSOR_STATE_DB_PATH: db, CURSOR_WEB_BASE_URL: 'https://cursor.com' };
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    resetCursorCookieCache();
    await rm(home, { recursive: true, force: true });
  });
  await mkdir(dataDir);
  await mkdir(join(home, '.cursor'));
  await writeFile(join(home, '.cursor/cli-config.json'), JSON.stringify({ authInfo: { authId: 'user_stale' } }));
  const cfg = { dataDir, deviceId: 'fixture', hostname: 'fixture', statsSince: since, localCollectSince: since };
  await writeFile(join(dataDir, 'config.json'), JSON.stringify(cfg));
  let csv = '';
  t.mock.method(globalThis, 'fetch', async () => new Response(csv));
  const poll = async (sub: string, rows: string, target = dataDir, suffix = 'fixture') => {
    const store = new DatabaseSync(db);
    try {
      store.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value TEXT)');
      const token = 'e30.' + Buffer.from(JSON.stringify({ sub })).toString('base64url') + '.' + suffix;
      store.prepare('INSERT OR REPLACE INTO ItemTable VALUES (?, ?)').run('cursorAuth/accessToken', token);
    } finally { store.close(); }
    resetCursorsCache(target);
    csv = header + rows;
    return syncCursor(target, { ...cfg, dataDir: target });
  };
  return { dataDir, home, poll };
}

test('Cursor replaces only the exported range including costs, survives switching back, restart and restore', async t => {
  const { home, dataDir, poll } = await fixture(t);
  await poll('auth0|user_first', first + second);
  const before = await createDataBackup(dataDir);
  const target = join(home, 'restored');
  await restoreDataBackup(before, target);
  const a = await trace(target);
  assert.equal(a.summary.tokens, 30);
  assert.equal((await poll('auth0|user_first', first + second, dataDir, 'rotated')).bucketsWritten, 0);
  resetCursorCookieCache();
  await poll('auth0|user_other', first);
  const b = await trace(dataDir);
  assert.equal(b.summary.tokens, 10);
  assert.equal(b.summary.knownCostUsd, 1);
  assert.equal(b.attribution.withAccountTokens, 10);
  assert.equal(a.attribution.withAccountTokens, 30);
  assert.notEqual(b.attribution.accounts[0]?.accountRef, a.attribution.accounts[0]?.accountRef);
  assert.equal((await loadCursors(dataDir)).cursor?.lastRecordTimestamp, '2026-07-01T00:00:00Z');
  const diff = await compareUsageHistory(target, dataDir, { all: true }, { now: new Date('2026-10-01') });
  assert.ok(diff.changes.some(row => row.model === 'alpha' && row.deltaTokens === 0 && row.reasons.includes('evidence')));
  assert.doesNotMatch(JSON.stringify([before, b, await readFile(join(dataDir, 'cursors.json'), 'utf8')]), /user_first|user_other|user_stale|e30\./);
  assert.equal((await poll('auth0|user_other', first)).bucketsWritten, 0);
  await clearCursors(dataDir);
  await poll('auth0|user_first', first + second);
  const again = await trace(dataDir);
  assert.deepEqual(again.attribution, a.attribution);
  assert.equal(again.summary.knownCostUsd, 3);
  assert.equal(again.records.find(row => row.key.includes('alpha'))?.revisions.length, 3);
  assert.equal((await poll('auth0|user_first', first + second, target)).bucketsWritten, 0);
  const rebuilt = join(home, 'rebuilt');
  await rebuildUsageHistory(dataDir, rebuilt);
  assert.deepEqual((await trace(rebuilt)).attribution, a.attribution);
});

test('Cursor leaves stale CLI-only identity unknown and rejects incomplete exports without retracting history', async t => {
  const { dataDir, poll } = await fixture(t);
  await poll('auth0|user_first', first + second);
  const broken = await poll('auth0|user_other', first + '2026-07-01T00:30:00Z,beta,4');
  assert.ok(broken.error);
  assert.equal((await trace(dataDir)).summary.tokens, 30);
  assert.equal((await poll('auth0|user_other', '')).bucketsWritten, 0);
  await poll('unrecognized', second);
  const current = await trace(dataDir);
  assert.equal(current.attribution.unknownAccountTokens, 20);
  assert.equal(current.attribution.withAccountTokens, 10);
  assert.equal(current.summary.tokens, 30);
});

test('snapshot identity is private, strictly validated and never retroactively inferred', async t => {
  const { dataDir, poll } = await fixture(t);
  await poll('auth0|user_first', first);
  const path = join(dataDir, 'queue/2026-07.jsonl');
  const row = JSON.parse(await readFile(path, 'utf8'));
  delete row.snapshot;
  await writeFile(path, JSON.stringify(row) + '\n');
  assert.equal((await trace(dataDir)).attribution.unknownAccountTokens, 10);
  await poll('auth0|user_other', second);
  assert.equal((await trace(dataDir)).attribution.unknownAccountTokens, 10);
  row.snapshot = { basis: 'cursor-export', accountRef: 'private-label' };
  await writeFile(path, JSON.stringify(row) + '\n');
  const broken = await trace(dataDir);
  assert.equal(broken.issues.counts.invalid_snapshot, 1);
  assert.doesNotMatch(JSON.stringify(broken), /private-label/);
  await assert.rejects(createDataBackup(dataDir));
});
