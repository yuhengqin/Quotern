import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLocalApiApp } from '../src/server/local-api.js';
import { BucketStore } from '../src/server/state.js';
import { localDateNow, addLocalDays } from '../src/timezone.js';
import type { QueueBucket, TudConfig } from '../src/types.js';

test('trend and both overview periods share a single history lookup per bucket snapshot', async () => {
  const today = localDateNow();
  const date = (delta: number) => addLocalDays(today, delta);
  const row = (day: number, tokens: number): QueueBucket => ({
    hour_start: `${date(day)}T12:00:00+08:00`, source: 'codex', model: 'gpt-5', project: 'P',
    input_tokens: tokens, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0, total_tokens: tokens, conversation_count: 1,
  });
  const store = new BucketStore();
  let oldReads = 0;
  const historical = row(-80, 7);
  store.apply([{ ...historical, get input_tokens() { oldReads++; return historical.input_tokens; } },
    row(-2, 10), row(-4, 5), row(-1, 20)]);
  const config = { localCollectSince: date(-100), lastSyncAt: null } as TudConfig;
  const app = createLocalApiApp({ dataDir: 'unused-report-test', getConfig: () => config, bucketStore: store });
  const read = async (query: string) => {
    const response = await app.request('/functions/tud-usage-' + query);
    assert.equal(response.status, 200);
    return (await response.json()).data;
  };
  const range = `fromDate=${date(-2)}&toDate=${date(-1)}`;
  const overview = () => read(`report?period=overview&${range}`);
  const trend = () => read(`trend?granularity=daily&${range}`);
  const [chart, report] = await Promise.all([trend(), overview()]);
  assert.deepEqual(chart.points.map((point: { tokens: number }) => point.tokens), [10, 20]);
  assert.equal(report.summary.tokens, 30);
  assert.ok(report.insights.comparison);
  assert.equal(oldReads, 1, 'unrelated history must only be validated once across all three selections');
  config.lastSyncAt = '2026-01-01T01:00:00Z';
  assert.equal((await overview()).coverage.lastSyncAt, config.lastSyncAt);
  await trend();
  assert.equal(oldReads, 1, 'focus refresh must not revisit out-of-range history');
  store.apply([row(-1, 40)]);
  assert.equal((await overview()).summary.tokens, 50);
  assert.equal((await trend()).points[1].tokens, 40);
  assert.equal(oldReads, 2, 'a replacement invalidates the shared snapshot once');
});

test('usage and cost reports remain available after removing platform billing endpoints', async () => {
  const today = localDateNow();
  const store = new BucketStore();
  store.apply(['cursor', 'codex'].map(source => ({
    hour_start: `${today}T00:00:00+08:00`, source, model: 'unlisted-test-model', project: 'Example',
    input_tokens: 100, output_tokens: 20, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0, total_tokens: 120, conversation_count: 1,
    ...(source === 'cursor' ? { reported_cost_usd: 0.5 } : {}),
  })));
  const config = { statsSince: '2020-01-01', localCollectSince: '2020-01-01' } as TudConfig;
  const app = createLocalApiApp({ dataDir: 'unused-report-test', getConfig: () => config, bucketStore: store,
    runSyncViaRunner: async () => { throw new Error('must not sync'); } });
  const response = await app.request(`/functions/tud-usage-report?fromDate=${today}&toDate=${today}`);
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.summary.tokens, 240);
  assert.equal(data.summary.costExplanation.reportedCostUsd, 0.5);
  assert.ok(data.summary.costExplanation.estimatedCostUsd > 0);
  assert.equal(data.summary.costUsd, data.summary.knownCostUsd);
  assert.ok(data.summary.costUsd > 0.5);
  assert.equal((await app.request('/functions/tud-pricing')).status, 200);
  assert.equal((await app.request('http://localhost/functions/tud-billing?days=30')).status, 404);
  assert.equal((await app.request('http://localhost/functions/tud-billing/refresh', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"days":30}',
  })).status, 404);
});

test('read-only report endpoint scopes explanations to the selected date and sources', async () => {
  const today = localDateNow();
  const store = new BucketStore();
  store.apply(['codex', 'claude'].map((source) => ({
    hour_start: `${today}T04:00:00Z`, source, model: 'unlisted-test-model', project: 'Example',
    input_tokens: 100, output_tokens: 20, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0, total_tokens: 120, conversation_count: 1,
  })));
  const config = { statsSince: '2020-01-01', localCollectSince: '2020-01-01' } as TudConfig;
  const app = createLocalApiApp({ dataDir: 'unused-report-test', getConfig: () => config, bucketStore: store, runSyncViaRunner: async () => { throw new Error('must not sync'); } });
  const response = await app.request(`/functions/tud-usage-report?fromDate=${today}&toDate=${today}&sources=codex`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.data.summary.tokens, 120);
  assert.equal(body.data.summary.costExplanation.defaultPricedTokens, 120);
  assert.equal(body.data.coverage.snapshot, 'runtime');
  for (const query of ['days=abc', 'days=0', 'period=sessions', 'sources=typo', `fromDate=${today}`, `fromDate=${today}&toDate=${addLocalDays(today, -1)}`, 'surprise=yes']) {
    assert.equal((await app.request(`/functions/tud-usage-report?${query}`)).status, 400, query);
  }
});

test('trend endpoint filters source and rejects invalid or ambiguous query dimensions', async () => {
  const today = localDateNow();
  const store = new BucketStore();
  store.apply(['codex', 'claude'].map(source => ({ hour_start: `${today}T00:00:00+08:00`, source, model: 'trend-fixture', project: 'Example', input_tokens: 100, output_tokens: 20, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 120, conversation_count: 1 })));
  const config = { statsSince: '2020-01-01', localCollectSince: '2020-01-01' } as TudConfig;
  const app = createLocalApiApp({ dataDir: 'unused-trend-test', getConfig: () => config, bucketStore: store, runSyncViaRunner: async () => { throw new Error('must not sync'); } });
  const response = await app.request(`/functions/tud-usage-trend?fromDate=${today}&toDate=${today}&sources=claude&granularity=hourly`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.data.points.reduce((sum: number, point: { tokens: number }) => sum + point.tokens, 0), 120);
  assert.equal(body.data.points[0].key, `${today}T00`);
  for (const query of ['days=abc', 'days=0', 'sources=typo', 'granularity=minute', 'granularity=daily&granularity=hourly', `fromDate=${today}`, `days=1&fromDate=${today}&toDate=${today}`, 'surprise=yes']) {
    assert.equal((await app.request(`/functions/tud-usage-trend?${query}`)).status, 400, query);
  }
});
