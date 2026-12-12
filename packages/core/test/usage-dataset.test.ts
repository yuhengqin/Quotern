import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { appendDashboardRangeQuery, previousRollingRange, resolveDashboardFetchDays, rollingDayRange } from '../src/dashboard-range.js';
import { createLocalApiApp } from '../src/server/local-api.js';
import { BucketStore, createAggregateCache } from '../src/server/state.js';
import { localDateDaysAgo } from '../src/timezone.js';
import type { QueueBucket, TudConfig } from '../src/types.js';

function row(hours: number): QueueBucket {
  return {
    hour_start: new Date(Date.now() - hours * 3600_000).toISOString(), source: 'codex', project: 'fixture', model: 'gpt-5',
    total_tokens: hours, input_tokens: hours, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    output_tokens: 0, reasoning_output_tokens: 0, conversation_count: 1,
  };
}

test('one snapshot matches all individual reads for calendar and moving windows', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-dataset-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new BucketStore();
  const config = { statsSince: '2020-01-01' } as TudConfig;
  store.apply([row(1), row(26), row(100), row(360)]);
  const cache = await createAggregateCache(dir, store.getRows());
  const app = createLocalApiApp({
    dataDir: dir, getConfig: () => config, bucketStore: store, aggregateCache: cache,
    getHookStatus: async () => ({ codex: true, claude: false }),
  });
  const read = async (path: string) => {
    const response = await app.request('/functions/tud-' + path);
    assert.equal(response.status, 200, path);
    return (await response.json()).data;
  };
  const prefix = 'usage-dataset?query=';
  const request = (query: unknown) => prefix + encodeURIComponent(JSON.stringify(query));
  const range = rollingDayRange();
  // Selection spanned a full year when the page opened two days ago.
  const aged = resolveDashboardFetchDays(365, null, new Date(), {
    start: localDateDaysAgo(367), end: localDateDaysAgo(3),
  });
  assert.equal(aged.dailyDays, 732);
  for (const input of [resolveDashboardFetchDays(7), aged, resolveDashboardFetchDays(1, null, new Date(), range)]) {
    const data = await read(request(input));
    const part = async (kind: string, days: number, dates?: typeof range) => {
      const params = new URLSearchParams({ days: String(days) });
      appendDashboardRangeQuery(params, dates);
      return read('usage-' + kind + '?' + params);
    };
    assert.equal(data.revision, store.getRevision());
    assert.deepEqual(data.summary, await read('usage-summary'));
    assert.deepEqual(data.syncStatus, await read('sync-status'));
    assert.deepEqual(data.dailyRows, (await part('daily', input.dailyDays, input.dailyRange)).days);
    assert.deepEqual(data.hourlyRows, (await part('hourly', input.hourlyDays, input.hourlyRange)).hours);
    const models = await part('model-breakdown', input.breakdownDays, input.breakdownRange);
    assert.deepEqual(data.modelRows, models.models);
    assert.deepEqual(data.projectRows, models.projects);
    if (input.breakdownRange?.fromTime) {
      assert.deepEqual(data.window.dailyRows, (await part('daily', 2, range)).days);
      assert.deepEqual(data.window.hourlyRows, (await part('hourly', 2, range)).hours);
      assert.deepEqual(data.window.previousHourlyRows, (await part('hourly', 3, previousRollingRange(range))).hours);
    }
  }
  const previous = store.getRows();
  assert.strictEqual(previous, store.getRows());
  const delta = store.apply([row(2)]);
  await cache.onBucketsChanged(store.getRows(), delta);
  assert.notStrictEqual(previous, store.getRows());
  assert.equal((await read(request(resolveDashboardFetchDays(7)))).summary.totalTokens, 489);
  for (const query of [prefix + '%', request({}), request({ ...resolveDashboardFetchDays(1), hourlyDays: -1 }),
    request({ ...resolveDashboardFetchDays(7), dailyRange: { start: 'invalid', end: '2026-01-01' } }),
    request(resolveDashboardFetchDays(7)) + '&query=duplicate']) {
    assert.equal((await app.request('/functions/tud-' + query)).status, 400);
  }
});

test('optional diagnostics cannot wait for the collector transaction', async t => {
  const { withDataTransaction } = await import('../src/data-transaction.js');
  const { writeFile, unlink } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'quotern-diagnostics-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bucketStore = new BucketStore();
  bucketStore.apply([row(60)]);
  const app = createLocalApiApp({ dataDir: dir, bucketStore, getConfig: () => ({ statsSince: '2020-01-01' } as TudConfig),
    getHookStatus: async () => ({ claude: false, codex: false }) });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let ready!: () => void;
  const acquired = new Promise<void>(resolve => { ready = resolve; });
  const marker = join(dir, '.pending-usage.json');
  const writing = withDataTransaction(dir, async () => {
    await writeFile(marker, '{"version":1,"rows":[]}');
    ready(); await gate; await unlink(marker);
  });
  await acquired;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const query = encodeURIComponent(JSON.stringify(resolveDashboardFetchDays(7)));
    const response = await Promise.race([app.request('/functions/tud-usage-dataset?query=' + query),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('blocked on writer')), 1000); })]);
    assert.equal((await response.json()).data.summary.totalTokens, 60);
  } finally { clearTimeout(timer); release(); await writing; }
});
