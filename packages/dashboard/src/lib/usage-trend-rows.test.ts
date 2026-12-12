import { readUsageDataset } from '@quotern/dashboard-shared/usage-dataset';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import { aggregateDaily, aggregateHourly, aggregateUsageTrend, applyRemotePricingOverlay, resetPricingRuntime, type QueueBucket } from 'quotern-core';
import { buildUsageTrendChartRows } from 'quotern-core/dashboard-trend';
import { buildDashboardDataFromDataset } from './dashboard-data.ts';
import { formatUsd } from './format.ts';
import { projectSourceFilteredTrend } from './usage-trend-rows.ts';
import { summarizeTrendRows } from './usage-filter.ts';

test('7D source filtering projects exact cost ($1 vs $9), inputTokens, and outputTokens instead of token-share split', (t) => {
  applyRemotePricingOverlay({
    exact: {
      'fixture-one': { input: 10_000, output: 10_000 },
      'fixture-nine': { input: 90_000, output: 90_000 },
    },
  });
  t.after(() => resetPricingRuntime());

  const rows: QueueBucket[] = [
    {
      source: 'claude',
      model: 'fixture-one',
      project: 'demo',
      hour_start: '2026-10-08T02:00:00.000Z',
      input_tokens: 80,
      output_tokens: 20,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 100,
      conversation_count: 1,
    },
    {
      source: 'codex',
      model: 'fixture-nine',
      project: 'demo',
      hour_start: '2026-10-08T02:00:00.000Z',
      input_tokens: 10,
      output_tokens: 90,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 100,
      conversation_count: 1,
    },
  ];
  const trend = aggregateUsageTrend(
    rows,
    { granularity: 'daily', fromDate: '2026-09-25', toDate: '2026-10-08', sources: ['claude'] },
    { collectSince: '2026-09-01T00:00:00.000Z', now: new Date('2026-10-08T12:00:00.000Z'), lastSyncAt: null, snapshot: 'runtime' },
  );
  const projected = projectSourceFilteredTrend({
    currentTrend: trend,
    rangeDays: 7,
    rangeStart: '2026-10-02',
    rangeEnd: '2026-10-08',
    hourly: false,
    upToHour: 20,
    availableFromDate: '2026-09-01',
  });
  const summary = summarizeTrendRows({
    dailyRows: projected.dailyRows,
    hourlyRows: [],
    hourly: false,
  });
  assert.equal(summary.totalTokens, 100);
  assert.equal(summary.inputTokens, 80);
  assert.equal(summary.outputTokens, 20);
  assert.equal(summary.totalCostUsd, 1);
  assert.deepEqual(projected.cost, { costUsd: 1, knownCostUsd: 1, unpricedTokens: 0, tokens: 100 });
});

test('projectSourceFilteredTrend preserves unknown cost state when tokens are unpriced', (t) => {
  applyRemotePricingOverlay({ exact: { 'unpriced-fixture-model': {} } });
  t.after(() => resetPricingRuntime());
  const rows: QueueBucket[] = [
    {
      source: 'codex',
      model: 'unpriced-fixture-model',
      project: 'demo',
      hour_start: '2026-10-08T02:00:00.000Z',
      input_tokens: 7,
      output_tokens: 5,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 12,
      conversation_count: 1,
    },
  ];
  const trend = aggregateUsageTrend(
    rows,
    { granularity: 'daily', fromDate: '2026-09-25', toDate: '2026-10-08', sources: ['codex'] },
    { collectSince: '2026-09-01T00:00:00.000Z', now: new Date('2026-10-08T12:00:00.000Z'), lastSyncAt: null, snapshot: 'runtime' },
  );
  const projected = projectSourceFilteredTrend({
    currentTrend: trend,
    rangeDays: 7,
    rangeStart: '2026-10-02',
    rangeEnd: '2026-10-08',
    hourly: false,
    upToHour: 20,
    availableFromDate: '2026-09-01',
  });
  assert.equal(projected.cost.costUsd, null);
  assert.equal(projected.cost.knownCostUsd, 0);
  assert.equal(projected.cost.unpricedTokens, 12);
  assert.equal(projected.cost.tokens, 12);
  assert.equal(projected.metricTrends.totalCostUsd, null);
  assert.equal(projected.dailyRows.find((r) => r.date === '2026-10-08')?.unpricedTokens, 12);

  const daily = aggregateDaily(rows, 7, '2026-09-25T00:00:00.000Z', undefined, { fromDate: '2026-10-02', toDate: '2026-10-08' });
  assert.equal(daily.days[0]?.unpricedTokens, 12);
  const hourly = aggregateHourly(rows, 7, '2026-09-25T00:00:00.000Z', undefined, { fromDate: '2026-10-02', toDate: '2026-10-08' });
  assert.equal(hourly.hours[0]?.unpricedTokens, 12);
  const chartPoints = buildUsageTrendChartRows({ dailyRows: projected.dailyRows, hourly: false, hourlyRows: [] });
  assert.equal(chartPoints.find((p) => p.label === '2026-10-08')?.unpricedTokens, 12);
});

test('projectSourceFilteredTrend propagates unpricedTokens for mixed $1 priced + 12 unpriced tokens', (t) => {
  applyRemotePricingOverlay({
    exact: {
      'fixture-one': { input: 10_000, output: 10_000 },
      'unpriced-fixture-model': {},
    },
  });
  t.after(() => resetPricingRuntime());
  const rows: QueueBucket[] = [
    {
      source: 'claude',
      model: 'fixture-one',
      project: 'demo',
      hour_start: '2026-10-08T02:00:00.000Z',
      input_tokens: 80,
      output_tokens: 20,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 100,
      conversation_count: 1,
    },
    {
      source: 'claude',
      model: 'unpriced-fixture-model',
      project: 'demo',
      hour_start: '2026-10-08T02:00:00.000Z',
      input_tokens: 7,
      output_tokens: 5,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 12,
      conversation_count: 1,
    },
  ];
  const trend = aggregateUsageTrend(
    rows,
    { granularity: 'daily', fromDate: '2026-09-25', toDate: '2026-10-08', sources: ['claude'] },
    { collectSince: '2026-09-01T00:00:00.000Z', now: new Date('2026-10-08T12:00:00.000Z'), lastSyncAt: null, snapshot: 'runtime' },
  );
  const projected = projectSourceFilteredTrend({
    currentTrend: trend,
    rangeDays: 7,
    rangeStart: '2026-10-02',
    rangeEnd: '2026-10-08',
    hourly: false,
    upToHour: 20,
    availableFromDate: '2026-09-01',
  });
  assert.deepEqual(projected.cost, { costUsd: null, knownCostUsd: 1, unpricedTokens: 12, tokens: 112 });
  assert.equal(projected.metricTrends.totalCostUsd, null);
  assert.equal(projected.dailyRows.find((r) => r.date === '2026-10-08')?.unpricedTokens, 12);
});

test('dataset uses one request, and only a missing endpoint authorizes legacy fallback', async () => {
  const unexpected = async (): Promise<never> => assert.fail('unexpected legacy request');
  const legacy = {
    fetchSummary: unexpected, fetchSyncStatus: unexpected, fetchDaily: unexpected,
    fetchHourly: unexpected, fetchModelBreakdown: unexpected,
  };
  const requests: string[] = [];
  const dataset = { summary: { totalTokens: 17 }, revision: 3 };
  const result = await readUsageDataset({ dailyDays: 365, breakdownDays: 7 }, {
    ...legacy, async request<T>(path: string) { requests.push(path); return dataset as T; },
  });
  assert.equal(result, dataset);
  assert.equal(requests.length, 1);
  const url = new URL(requests[0]!, 'http://localhost');
  assert.equal(url.pathname, '/functions/tud-usage-dataset');
  assert.deepEqual(JSON.parse(url.searchParams.get('query')!), { dailyDays: 365, breakdownDays: 7, hourlyDays: 7 });
  const failure = Object.assign(new Error('read failed'), { status: 500 });
  await assert.rejects(readUsageDataset(7, { ...legacy, async request() { throw failure; } }), error => error === failure);
});

test('fetchUsageDataset rejects instead of returning empty today hours when fetchHourly fails', async () => {
  const apiSource = readFileSync(new URL('./api.ts', import.meta.url), 'utf8');
  const transpiled = ts.transpileModule(apiSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  const modules: Record<string, unknown> = {
    '@quotern/dashboard-shared/usage-dataset': { readUsageDataset },
    'quotern-core/dashboard-range': { appendDashboardRangeQuery: () => {}, previousRollingRange: () => ({}) },
    'quotern-core/leaderboard': { LEADERBOARD_DEFAULT_LIMIT: 50 },
    './pricing-data.ts': {},
    './demo-bootstrap.ts': { readDemoBootstrap: () => undefined },
    './demo-runtime.ts': { isDemoMode: () => false },
    './device-filter.ts': { appendDeviceIdsQuery: (u: string) => u, hydrateActiveDeviceIds: () => {}, resolveDeviceFilterUserKey: () => '' },
  };
  runInNewContext(transpiled, {
    exports,
    require: (name: string) => modules[name] ?? {},
    URLSearchParams,
    AbortSignal,
    window: { location: { pathname: '/' } },
    fetch: async (input: string) => {
      if (String(input).includes('missing-resource')) return Response.json({ success: false, message: 'RESOURCE_REMOVED' }, { status: 404 });
      if (String(input).includes('usage-dataset')) return new Response('Not found', { status: 404 });
      if (String(input).includes('usage-hourly')) {
        return new Response('boom', { status: 500 });
      }
      if (String(input).includes('usage-daily')) {
        return Response.json({ success: true, message: 'ok', data: { days: [{ date: '2026-10-08', tokens: 100, costUsd: 1, models: { 'm:a': 100 } }] } });
      }
      if (String(input).includes('usage-model-breakdown')) {
        return Response.json({ success: true, message: 'ok', data: { models: [{ model: 'm', source: 'a', tokens: 100, costUsd: 1, pct: 100 }], projects: [] } });
      }
      return Response.json({ success: true, message: 'ok', data: { statsSince: '2026-10-01', totalTokens: 100, totalCostUsd: 1, todayTokens: 100, todayCostUsd: 1, bySource: [] } });
    },
  });
  await assert.rejects(exports.fetchUsageDataset(1), /500/);
  await assert.rejects(exports.request('/functions/tud-missing-resource'), /RESOURCE_REMOVED/);
});

test('buildDashboardDataFromDataset preserves sub-cent daily cost alongside unpricedTokens so chart tooltip formats <$0.01', () => {
  const dataset = {
    summary: {
      statsSince: '2026-10-01',
      totalTokens: 22,
      totalCostUsd: 0.001,
      todayTokens: 22,
      todayCostUsd: 0.001,
      bySource: [{ source: 'claude', tokens: 22, costUsd: 0.001, pct: 100, models: [] }],
    },
    dailyRows: [
      {
        date: '2026-10-08',
        tokens: 22,
        costUsd: 0.001,
        unpricedTokens: 12,
        inputTokens: 17,
        outputTokens: 5,
        models: {},
      },
    ],
    hourlyRows: [],
    modelRows: [],
    projectRows: [],
    syncStatus: null,
  };
  const view = buildDashboardDataFromDataset(dataset, 7, { start: '2026-10-02', end: '2026-10-08' });
  const targetDay = view.dailyUsage.find((row) => row.date === '2026-10-08');
  assert.equal(targetDay?.costUsd, 0.001);
  assert.equal(targetDay?.unpricedTokens, 12);
  const chartPoints = buildUsageTrendChartRows({ dailyRows: view.dailyUsage, hourly: false, hourlyRows: [] });
  const point = chartPoints.find((p) => p.label === '2026-10-08');
  assert.equal(point?.costUsd, 0.001);
  assert.equal(point?.unpricedTokens, 12);
  assert.equal(formatUsd(point?.costUsd), '<$0.01');
});
