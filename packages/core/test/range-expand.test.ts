import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import {
  clearCursors,
  loadCursors,
  loadRecentBuckets,
  resetCursorsCache,
} from '../src/queue/index.js';
import { resetJsonlWalkCache } from '../src/parsers/shared.js';
import { BucketStore, ensureLocalCollectRange } from '../src/server/state.js';
import { syncAll } from '../src/sync/index.js';
import type { QueueBucket, TudConfig } from '../src/types.js';

const DAY_MS = 24 * 3600_000;

function daysAgoIso(days: number, hourOffset = 0): string {
  return new Date(Date.now() - days * DAY_MS + hourOffset * 3600_000).toISOString();
}

/** Config with both floors at `days` ago, like the dashboard 7D / 90D switch. */
function configForDays(days: number): TudConfig {
  return {
    deviceId: 'test-device',
    statsSince: daysAgoIso(days),
    localCollectSince: daysAgoIso(days),
    hostname: 'test-host',
    dataDir: '',
  } as TudConfig;
}

function claudeLine(opts: {
  id: string;
  timestamp: string;
  input: number;
  output: number;
}): string {
  return JSON.stringify({
    type: 'assistant',
    uuid: `uuid-${opts.id}`,
    requestId: `req-${opts.id}`,
    timestamp: opts.timestamp,
    cwd: '/tmp/demo',
    message: {
      id: `msg-${opts.id}`,
      model: 'claude-sonnet-4-5',
      usage: { input_tokens: opts.input, output_tokens: opts.output },
    },
  });
}

interface Totals {
  total: number;
  conversations: number;
}

async function queueTotals(dataDir: string, config: TudConfig): Promise<Totals> {
  const rows: QueueBucket[] = await loadRecentBuckets(
    dataDir,
    config.localCollectSince ?? config.statsSince,
  );
  return {
    total: rows.reduce((sum, row) => sum + row.total_tokens, 0),
    conversations: rows.reduce((sum, row) => sum + row.conversation_count, 0),
  };
}

/** Fresh HOME so parsers only see the fixtures written by one test. */
async function makeHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'tud-range-home-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  resetJsonlWalkCache();
  return home;
}

async function makeDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tud-range-data-'));
  resetCursorsCache(dir);
  return dir;
}

async function writeClaudeSession(home: string, name: string, lines: string[]): Promise<string> {
  const projectDir = join(home, '.claude', 'projects', '-tmp-demo');
  await mkdir(projectDir, { recursive: true });
  const file = join(projectDir, name);
  await writeFile(file, `${lines.join('\n')}\n`, 'utf8');
  resetJsonlWalkCache();
  return file;
}

function withHome(fn: () => Promise<void>): () => Promise<void> {
  return async () => {
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    try {
      await fn();
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevProfile;
      resetJsonlWalkCache();
    }
  };
}

test(
  'widening the collect range does not recount already ingested usage',
  withHome(async () => {
    const home = await makeHome();
    const dataDir = await makeDataDir();
    await writeClaudeSession(home, 'session-recent.jsonl', [
      claudeLine({ id: 'a', timestamp: daysAgoIso(2), input: 100, output: 20 }),
    ]);

    const week = configForDays(7);
    await syncAll(dataDir, week, 'claude');
    assert.deepEqual(await queueTotals(dataDir, week), { total: 120, conversations: 1 });

    // ensureLocalCollectRange: move the floor, clear cursors, re-sync.
    const quarter = configForDays(90);
    await clearCursors(dataDir);
    await syncAll(dataDir, quarter, 'claude');

    assert.deepEqual(await queueTotals(dataDir, quarter), { total: 120, conversations: 1 });
  }),
);

test(
  '7D then 90D matches a plain 90D scan',
  withHome(async () => {
    const home = await makeHome();
    await writeClaudeSession(home, 'session-mixed.jsonl', [
      claudeLine({ id: 'old', timestamp: daysAgoIso(40), input: 200, output: 40 }),
      claudeLine({ id: 'recent', timestamp: daysAgoIso(2), input: 100, output: 20 }),
    ]);

    const week = configForDays(7);
    const quarter = configForDays(90);

    const expanded = await makeDataDir();
    await syncAll(expanded, week, 'claude');
    assert.deepEqual(await queueTotals(expanded, week), { total: 120, conversations: 1 });
    await clearCursors(expanded);
    await syncAll(expanded, quarter, 'claude');

    const direct = await makeDataDir();
    await syncAll(direct, quarter, 'claude');

    assert.deepEqual(await queueTotals(direct, quarter), { total: 360, conversations: 2 });
    assert.deepEqual(await queueTotals(expanded, quarter), await queueTotals(direct, quarter));
  }),
);

test(
  'repeated rescans stay idempotent',
  withHome(async () => {
    const home = await makeHome();
    const dataDir = await makeDataDir();
    await writeClaudeSession(home, 'session-retry.jsonl', [
      claudeLine({ id: 'a', timestamp: daysAgoIso(2), input: 100, output: 20 }),
    ]);

    const quarter = configForDays(90);
    await syncAll(dataDir, quarter, 'claude');
    const first = await queueTotals(dataDir, quarter);

    // A crash between clearCursors and sync, or a poll racing the expansion,
    // makes the same rescan run more than once.
    for (let i = 0; i < 2; i++) {
      await clearCursors(dataDir);
      await syncAll(dataDir, quarter, 'claude');
      assert.deepEqual(await queueTotals(dataDir, quarter), first);
    }
  }),
);

test(
  'incremental sync after a rescan still adds new events',
  withHome(async () => {
    const home = await makeHome();
    const dataDir = await makeDataDir();
    const file = await writeClaudeSession(home, 'session-live.jsonl', [
      claudeLine({ id: 'a', timestamp: daysAgoIso(2), input: 100, output: 20 }),
    ]);

    const quarter = configForDays(90);
    await syncAll(dataDir, quarter, 'claude');
    await clearCursors(dataDir);
    await syncAll(dataDir, quarter, 'claude');
    assert.deepEqual(await queueTotals(dataDir, quarter), { total: 120, conversations: 1 });

    // Same hour as the snapshot row: the delta must land on top of it.
    await appendFile(
      file,
      `${claudeLine({
        id: 'b',
        timestamp: daysAgoIso(2, 0.1),
        input: 25,
        output: 5,
      })}\n`,
      'utf8',
    );
    await syncAll(dataDir, quarter, 'claude');

    assert.deepEqual(await queueTotals(dataDir, quarter), { total: 150, conversations: 2 });
  }),
);

test(
  'codex backfill replaces its rows instead of stacking them',
  withHome(async () => {
    const home = await makeHome();
    const dataDir = await makeDataDir();
    const prevCodexHome = process.env.CODEX_HOME;
    const codexHome = join(home, '.codex');
    process.env.CODEX_HOME = codexHome;
    try {
      const day = new Date(Date.now() - 2 * DAY_MS);
      const sessionsDir = join(
        codexHome,
        'sessions',
        String(day.getUTCFullYear()),
        String(day.getUTCMonth() + 1).padStart(2, '0'),
        String(day.getUTCDate()).padStart(2, '0'),
      );
      await mkdir(sessionsDir, { recursive: true });
      await writeFile(
        join(sessionsDir, 'rollout-range.jsonl'),
        `${[
          JSON.stringify({
            type: 'session_meta',
            timestamp: daysAgoIso(2),
            payload: { id: 'range-session', cwd: '/tmp/demo' },
          }),
          JSON.stringify({
            type: 'event_msg',
            timestamp: daysAgoIso(2),
            payload: {
              type: 'token_count',
              info: {
                last_token_usage: {
                  input_tokens: 50,
                  cached_input_tokens: 0,
                  output_tokens: 10,
                  reasoning_output_tokens: 0,
                  total_tokens: 60,
                },
                model: 'gpt-5.4',
              },
            },
          }),
        ].join('\n')}\n`,
        'utf8',
      );
      resetJsonlWalkCache();

      const quarter = configForDays(90);
      await syncAll(dataDir, quarter, 'codex');
      const first = await queueTotals(dataDir, quarter);
      assert.equal(first.total, 60);

      await clearCursors(dataDir);
      await syncAll(dataDir, quarter, 'codex');
      assert.deepEqual(await queueTotals(dataDir, quarter), first);
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }
  }),
);

test('ensureLocalCollectRange only clears cursors when the floor moves earlier', async () => {
  const dataDir = await makeDataDir();
  const config = configForDays(7);
  const cleared: number[] = [];
  const synced: string[] = [];
  const deps = {
    dataDir,
    getConfig: () => config,
    bucketStore: new BucketStore(),
    runSyncViaRunner: async (reason: string) => {
      synced.push(reason);
      return [];
    },
    onCursorsCleared: () => {
      cleared.push(Date.now());
    },
  };

  await clearCursors(dataDir);
  await loadCursors(dataDir);

  const expand = await ensureLocalCollectRange(deps, 90);
  assert.equal(expand.expanded, true);
  assert.equal(cleared.length, 1, 'worker cursor cache must be invalidated on expand');
  assert.equal(synced.length, 1);
  const widened = expand.config.localCollectSince;

  // Narrowing back only changes the display window: no clear, no rescan, and
  // the collect floor stays where the wider range left it.
  const shrink = await ensureLocalCollectRange(deps, 7);
  assert.equal(shrink.expanded, false);
  assert.equal(shrink.sync, null);
  assert.equal(cleared.length, 1);
  assert.equal(synced.length, 1);
  assert.equal(shrink.config.localCollectSince, widened);
});

test(
  'sync worker: cursors cleared by another process backfill exactly once without explicit eviction',
  withHome(async () => {
    const home = await makeHome();
    const dataDir = await makeDataDir();
    await writeClaudeSession(home, 'session-worker.jsonl', [
      claudeLine({ id: 'old', timestamp: daysAgoIso(40), input: 200, output: 40 }),
      claudeLine({ id: 'recent', timestamp: daysAgoIso(2), input: 100, output: 20 }),
    ]);

    const week = configForDays(7);
    const quarter = configForDays(90);
    await syncAll(dataDir, week, 'claude');
    assert.deepEqual(await queueTotals(dataDir, week), { total: 120, conversations: 1 });

    await writeFile(join(dataDir, 'cursors.json'), '{}\n', 'utf8');
    const backfill = await syncAll(dataDir, quarter, 'claude');
    assert.ok(backfill[0]?.bucketsWritten);
    assert.deepEqual(await queueTotals(dataDir, quarter), { total: 360, conversations: 2 });
    assert.equal((await syncAll(dataDir, quarter, 'claude'))[0]?.bucketsWritten, 0);
  }),
);

test('two processes alternate collection without counting the same increment twice', withHome(async () => {
  const home = await makeHome();
  const data = await makeDataDir();
  const config = configForDays(7);
  const timestamp = daysAgoIso(1);
  const file = await writeClaudeSession(home, 'alternate.jsonl', [claudeLine({ id: 'first', timestamp, input: 100, output: 0 })]);
  await syncAll(data, config, 'claude');
  await appendFile(file, claudeLine({ id: 'second', timestamp, input: 30, output: 0 }) + '\n');
  const { execFileSync } = await import('node:child_process');
  const entry = new URL('../src/sync/index.js', import.meta.url).href;
  execFileSync(process.execPath, ['--input-type=module', '-e',
    'import {syncAll} from ' + JSON.stringify(entry) + "; await syncAll(process.argv[1],JSON.parse(process.argv[2]),'claude')",
    data, JSON.stringify(config)]);
  assert.equal((await syncAll(data, config, 'claude'))[0]?.bucketsWritten, 0);
  assert.equal((await queueTotals(data, config)).total, 130);
}));

test('interrupted commit replays absolute rows, then installs the staged cursors', withHome(async () => {
  const home = await makeHome();
  const data = await makeDataDir();
  const config = configForDays(7);
  await writeClaudeSession(home, 'interrupted.jsonl', [claudeLine({ id: 'first', timestamp: daysAgoIso(1), input: 100, output: 0 })]);
  const [result] = await syncAll(data, config, 'claude');
  await writeFile(join(data, '.next-cursors.json'), JSON.stringify(await loadCursors(data)));
  await writeFile(join(data, 'cursors.json'), '{}');
  await writeFile(join(data, '.pending-usage.json'), JSON.stringify({ version: 1, rows: result!.writtenBuckets }));
  await appendFile(join(data, 'queue', result!.writtenBuckets[0]!.hour_start.slice(0, 7) + '.jsonl'), '{"incomplete":');
  assert.equal((await syncAll(data, config, 'claude'))[0]?.bucketsWritten, 0);
  assert.equal((await queueTotals(data, config)).total, 100);
}));

test('failed backfill remains retryable across restart and concurrent retries', withHome(async () => {
  const home = await makeHome();
  const dataDir = await makeDataDir();
  const { loadConfig, saveConfig } = await import('../src/config.js');
  const { createLocalApiApp } = await import('../src/server/local-api.js');
  let config = configForDays(7);
  await writeClaudeSession(home, 'old.jsonl', [claudeLine({ id: 'late', timestamp: daysAgoIso(14), input: 60, output: 0 })]);
  let calls = 0;
  const makeApp = () => createLocalApiApp({
    dataDir, getConfig: () => config, bucketStore: new BucketStore(), runSyncViaRunner: async () => {
      if (++calls === 1) return [{ source: 'claude', filesProcessed: 0, eventsParsed: 0, bucketsWritten: 0, writtenBuckets: [], error: 'fault' }];
      return syncAll(dataDir, config, 'claude');
    },
  });
  let app = makeApp();
  const ensure = async () => (await (await app.request('/functions/tud-ensure-local-range', { method: 'POST', body: '{"days":30}' })).json()).data;
  const oldSettings = { ...config };
  assert.equal((await ensure()).sync.ok, false);
  assert.equal(config.coveredBeforeBackfill, oldSettings.localCollectSince);
  await saveConfig(dataDir, oldSettings);
  const pending = { ...config };
  const covered = await ensureLocalCollectRange({ dataDir, getConfig: () => config, bucketStore: new BucketStore() }, 7);
  assert.equal(covered.expanded, false);
  config = (await loadConfig(dataDir)).config;
  app = makeApp();
  const [retry] = await Promise.all([ensure(), ensure()]);
  assert.equal(retry.sync?.ok, true);
  assert.equal(calls, 2);
  assert.equal((await queueTotals(dataDir, config)).total, 60);
  await saveConfig(dataDir, pending);
  config = (await loadConfig(dataDir)).config;
  assert.equal(config.coveredBeforeBackfill, undefined);
  assert.equal((await ensure()).expanded, false);
}));

test('retry expands the live view and sealed days alongside imported recovery rows', withHome(async () => {
  const home = await makeHome();
  const dataDir = await makeDataDir();
  const { createLocalApiApp } = await import('../src/server/local-api.js');
  const { applySyncResults, createAggregateCache } = await import('../src/server/state.js');
  const { saveRecoveryRows } = await import('../src/usage-recovery.js');
  const config = configForDays(7);
  const hour = daysAgoIso(2).slice(0, 10) + 'T12:00:00.000Z';
  const usage = { input_tokens: 9, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0 };
  await saveRecoveryRows(dataDir, [{
    ...usage, source: 'claude', project: 'demo', model: 'claude-sonnet-4-5', hour_start: hour,
    total_tokens: 9, conversation_count: 1, token_quality: 'recorded',
    pricing_requests: [{ ...usage, id: 'a'.repeat(64), timestamp: hour }],
  }]);
  await writeClaudeSession(home, 'old.jsonl', [claudeLine({ id: 'older', timestamp: daysAgoIso(14), input: 60, output: 0 })]);
  const bucketStore = new BucketStore();
  await bucketStore.reload(dataDir, config.statsSince);
  const aggregateCache = await createAggregateCache(dataDir, bucketStore.getRows());
  const deps = { dataDir, getConfig: () => config, bucketStore, aggregateCache };
  let calls = 0;
  const app = createLocalApiApp({ ...deps, runSyncViaRunner: async () => {
    if (++calls === 1) return [{ source: 'claude', filesProcessed: 0, eventsParsed: 0, bucketsWritten: 0,
      writtenBuckets: [], sessionError: 'interrupted' }];
    const results = await syncAll(dataDir, config, 'claude');
    await applySyncResults(deps, results);
    return results;
  } });
  const ensure = () => app.request('/functions/tud-ensure-local-range', { method: 'POST', body: '{"days":30}' });
  const total = async () => (await (await app.request('/functions/tud-usage-summary')).json()).data.totalTokens;
  assert.equal(await total(), 9);
  assert.equal((await (await ensure()).json()).data.sync.status, 'partial');
  assert.equal((await (await ensure()).json()).data.sync.ok, true);
  assert.equal((await queueTotals(dataDir, config)).total, 60);
  assert.equal(await total(), 69);
  assert.equal(bucketStore.getRows().reduce((sum, row) => sum + row.total_tokens, 0), 69);
}));
