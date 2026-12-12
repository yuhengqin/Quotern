import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import {
  createSyncRunner,
  readNotifySignalSource,
  watchRuntimeSignals,
} from '../src/server/sync-on-signal.js';
import { syncAll } from '../src/sync/index.js';
import type { TudConfig } from '../src/types.js';
import {
  isolateAgentHome,
  SEEDED_CLAUDE,
  SEEDED_CODEX,
  seedClaudeSession,
  seedCodexSession,
} from './platform-fixtures.js';

function baseConfig(dataDir: string): TudConfig {
  return {
    deviceId: '550e8400-e29b-41d4-a716-446655440000',
    statsSince: '2026-01-01T00:00:00.000Z',
    hostname: 'test',
    dataDir,
    serverPort: 8252,
    lastSyncAt: null,
  };
}

test('readNotifySignalSource returns source from JSON payload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-signal-'));
  await writeFile(
    join(dir, 'notify.signal'),
    JSON.stringify({ ts: '2026-01-01T00:00:00Z', source: 'codex' }),
    'utf8',
  );
  assert.equal(await readNotifySignalSource(dir), 'codex');
});

test('readNotifySignalSource returns undefined when missing or invalid', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-signal-'));
  assert.equal(await readNotifySignalSource(dir), undefined);

  await writeFile(join(dir, 'notify.signal'), 'not-json', 'utf8');
  assert.equal(await readNotifySignalSource(dir), undefined);

  await writeFile(
    join(dir, 'notify.signal'),
    JSON.stringify({ ts: '2026-01-01T00:00:00Z' }),
    'utf8',
  );
  assert.equal(await readNotifySignalSource(dir), undefined);
});

test('createSyncRunner poll/manual sync all sources without checking hooks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-sync-runner-'));
  const config = baseConfig(dir);
  const calls: Array<{ source: string | undefined; reason: string }> = [];

  const { runSync } = createSyncRunner({
    dataDir: dir,
    getConfig: () => config,
    loadConfig: async () => ({ dir, config }),
    syncAllFn: async (_dataDir, _cfg, source) => {
      calls.push({ source, reason: 'captured' });
      return [];
    },
  });

  // Poll path — used by CLI/Desktop setInterval; must not require hooks.
  await runSync('poll');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.source, undefined);

  // Manual path with explicit channel (quotern sync --source / trigger-sync).
  await runSync('manual', 'claude');
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.source, 'claude');

  await runSync('manual', 'codex');
  assert.equal(calls.length, 3);
  assert.equal(calls[2]?.source, 'codex');
});

test('createSyncRunner notify.signal respects source from payload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-sync-source-'));
  const config = baseConfig(dir);
  const sources: Array<string | undefined> = [];

  const { runSync } = createSyncRunner({
    dataDir: dir,
    getConfig: () => config,
    loadConfig: async () => ({ dir, config }),
    syncAllFn: async (_dataDir, _cfg, source) => {
      sources.push(source);
      return [];
    },
  });

  await writeFile(
    join(dir, 'notify.signal'),
    JSON.stringify({ ts: '2026-01-01T00:00:00Z', source: 'claude' }),
    'utf8',
  );
  const signalSource = await readNotifySignalSource(dir);
  await runSync('notify.signal', signalSource);
  assert.deepEqual(sources, ['claude']);

  await writeFile(
    join(dir, 'notify.signal'),
    JSON.stringify({ ts: '2026-01-01T00:00:01Z', source: 'codex' }),
    'utf8',
  );
  await runSync('notify.signal', await readNotifySignalSource(dir));
  assert.deepEqual(sources, ['claude', 'codex']);
});

test('syncAll with source=claude|codex only runs that channel', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-sync-all-'));
  const config = baseConfig(dir);
  // Same sandbox as sync-staggered: without it this case parsed the real
  // ~/.claude and ~/.codex (~55s here) just to assert which channel ran.
  const home = await mkdtemp(join(tmpdir(), 'quotern-sync-all-home-'));
  const restoreEnv = isolateAgentHome(home);
  try {
    await seedClaudeSession(home);
    await seedCodexSession(home);

    const claudeOnly = await syncAll(dir, config, 'claude');
    assert.deepEqual(
      claudeOnly.map((r) => r.source),
      ['claude'],
    );
    // Filtering to one channel must still collect that channel's data — the
    // old assertion passed even when the round parsed nothing at all.
    assert.equal(claudeOnly[0]?.eventsParsed, SEEDED_CLAUDE.events);

    const codexOnly = await syncAll(dir, config, 'codex');
    assert.deepEqual(
      codexOnly.map((r) => r.source),
      ['codex'],
    );
    assert.equal(codexOnly[0]?.eventsParsed, SEEDED_CODEX.events);
  } finally {
    restoreEnv();
    await rm(dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test('createSyncRunner serializes overlapping poll and targeted notify', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-sync-busy-'));
  const config = baseConfig(dir);
  let active = 0;
  let maxActive = 0;
  let calls = 0;

  const { runSync, isBusy } = createSyncRunner({
    dataDir: dir,
    getConfig: () => config,
    loadConfig: async () => ({ dir, config }),
    syncAllFn: async () => {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 40));
      active -= 1;
      return [];
    },
  });

  const a = runSync('poll');
  assert.equal(isBusy(), true);
  const b = runSync('notify.signal', 'claude');
  const c = runSync('manual', 'claude');
  await Promise.all([a, b, c]);
  assert.equal(calls, 2);
  assert.equal(maxActive, 1);
  assert.equal(isBusy(), false);
});

test('watchRuntimeSignals runSyncOverride bypasses in-process createSyncRunner', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-sync-override-'));
  const config = baseConfig(dir);
  const reasons: string[] = [];
  const { stop, runSync } = watchRuntimeSignals({
    dataDir: dir,
    getConfig: () => config,
    loadConfig: async () => ({ dir, config }),
    refreshFromDisk: async () => {},
    isOwner: () => true,
    runSyncOverride: async (reason) => {
      reasons.push(reason);
      return [];
    },
  });
  try {
    await runSync('poll');
    assert.deepEqual(reasons, ['poll']);
  } finally {
    stop();
  }
});

test('watchRuntimeSignals reports active status across overlapping sync callers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-sync-activity-'));
  const config = baseConfig(dir);
  const active: boolean[] = [];
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const { stop, runSync } = watchRuntimeSignals({
    dataDir: dir,
    getConfig: () => config,
    loadConfig: async () => ({ dir, config }),
    refreshFromDisk: async () => {},
    isOwner: () => true,
    runSyncOverride: async () => { await pending; return []; },
    onSyncActivity: value => { active.push(value); },
  });
  try {
    const first = runSync('poll');
    const second = runSync('manual');
    assert.deepEqual(active, [true]);
    finish();
    await Promise.all([first, second]);
    assert.deepEqual(active, [true, false]);
  } finally {
    finish();
    stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a partial commit requires disk recovery before subsequent incremental delivery', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-owner-recover-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = baseConfig(dir);
  let attempts = 0, recoveries = 0, displayed = 0, disk = 0;
  const { runSync } = createSyncRunner({
    dataDir: dir, getConfig: () => config, loadConfig: async () => ({ dir, config }),
    syncAllFn: async () => {
      if (++attempts === 1) { disk = 130; throw new Error('later source failed'); }
      return [];
    },
    recover: async () => {
      if (++recoveries < 3) throw new Error('temporarily unreadable');
      displayed = disk;
    },
  });
  await assert.rejects(runSync('poll'), /later source failed/);
  await assert.rejects(runSync('manual'), /unreadable/);
  assert.equal(attempts, 1);
  await runSync('manual');
  assert.equal(displayed, 130);
  assert.equal(attempts, 2);
});

test('a backfill waits for manual collection and ignores its narrow cursors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-queued-range-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = baseConfig(dir);
  const { loadCursors } = await import('../src/queue/index.js');
  let rounds = 0;
  const { runSync } = createSyncRunner({
    dataDir: dir, getConfig: () => config, loadConfig: async () => ({ dir, config }),
    syncAllFn: async () => {
      if (++rounds === 1) await writeFile(join(dir, 'cursors.json'), '{"claude":{"files":{}}}');
      else assert.deepEqual(await loadCursors(dir), {});
      return [];
    },
  });
  await Promise.all([runSync('manual'), runSync('backfill')]);
  assert.equal(rounds, 2);
});
