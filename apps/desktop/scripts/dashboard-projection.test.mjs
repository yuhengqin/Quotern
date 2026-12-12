import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Bundle the actual hosts so the desktop import graph and the browser's demo
// clock are both exercised, without any application's real data directory.
async function loadProjection(path) {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL(path, import.meta.url))],
    platform: 'node', target: 'node22', bundle: true, write: false, format: 'esm',
  });
  return import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
}
const browser = await loadProjection('../../../packages/dashboard/src/lib/dashboard-data.ts');
const desktop = await loadProjection('../src/renderer/lib/dashboard-data.ts');
const range = { start: '2026-10-17', end: '2026-10-18' };
const model = { source: 'claude', model: 'a', tokens: 200, costUsd: 0.000000008, pct: 100 };
const day = (date, requests) => ({
  date, tokens: 100, inputTokens: 17, outputTokens: 2, cachedInputTokens: 77, cacheCreationInputTokens: 4,
  costUsd: model.costUsd / 2, unpricedTokens: 1, models: { a: 100 },
  projects: [{ project: 'sample', tokens: 100, models: { a: 100 } }],
  localMetrics: { requestCount: requests, knownRequestCount: 2 },
});
const dataset = {
  dailyRows: [day(range.start, 2), day(range.end, null)],
  summary: { totalTokens: 200, totalCostUsd: model.costUsd, todayTokens: 100, todayCostUsd: model.costUsd / 2, statsSince: '2026-01-01', bySource: [] },
  hourlyRows: [], modelRows: [model], syncStatus: null, projectRows: [{ project: 'sample', tokens: 200, costUsd: model.costUsd, models: [model] }],
};
const now = Date.parse('2026-10-18T06:30:00Z');
for (const [name, host] of [['browser', browser], ['desktop', desktop]]) {
  test(name + ' preserves raw costs, independent cache reads and partial request counts', t => {
    t.mock.timers.enable({ apis: ['Date'], now });
    const view = host.buildDashboardDataFromDataset(dataset, 2, range);
    assert.equal(view.summary.totalTokens, 200);
    assert.equal(view.summary.inputTokens, 34);
    assert.equal(view.summary.cachedInputTokens, 154);
    assert.equal(view.summary.requestCount, null);
    assert.equal(view.summary.knownRequestCount, 4);
    assert.equal(view.summary.totalCostUsd, model.costUsd);
    assert.equal(view.toolModelUsage[0].costUsd, model.costUsd);
    assert.equal(view.projectModelUsage[0].costUsd, model.costUsd);
    assert.equal(view.distributions.models[0].costUsd, model.costUsd);
    assert.equal(view.todayHourlyUsage.length, 15);
    const daily = host.projectDashboardForDate(view, range.start);
    assert.equal(daily.rangeDailyUsage[0].costUsd, model.costUsd / 2);
    assert.equal(daily.rangeDailyUsage[0].unpricedTokens, 1);
    assert.equal(daily.summary.totalCostUsd, model.costUsd / 2);
    assert.equal(daily.modelRows[0].costUsd, model.costUsd / 2);
    assert.equal(daily.projectModelUsage[0].costUsd, model.costUsd / 2);
    assert.equal(daily.summary.requestCount, 2);
    assert.equal(daily.todayHourlyUsage.length, 24);
  });
  test(name + ' never allocates a priced row’s cost to a zero-cost model', t => {
    t.mock.timers.enable({ apis: ['Date'], now });
    const costUsd = 0.011233445566;
    const input = {
      ...dataset,
      dailyRows: dataset.dailyRows.map(row => ({ ...row, costUsd: costUsd / 2 })),
      modelRows: [{ ...model, tokens: 100, costUsd }, { ...model, model: 'b', tokens: 100, costUsd: 0 }],
    };
    const view = host.buildDashboardDataFromDataset(input, 2, range);
    assert.deepEqual(view.distributions.models.map(row => row.costUsd), [costUsd, 0]);
    assert.equal(view.toolModelUsage[0].models[0].costUsd, costUsd);
  });
}

test('both hosts select the exact rolling window and retain their own empty and trend handling', t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const rolling = { ...range, fromTime: '2026-10-17T06:30:00Z', toTime: '2026-10-18T06:30:00Z' };
  const window = { dailyRows: dataset.dailyRows.slice(1), hourlyRows: [], previousHourlyRows: [] };
  const data = { ...dataset, window };
  const web = browser.buildDashboardDataFromDataset(data, 1, rolling);
  const local = desktop.buildDashboardDataFromDataset(data, 1, rolling);
  assert.deepEqual(web.rangeDailyUsage, local.rangeDailyUsage);
  assert.deepEqual(web.todayHourlyUsage, local.todayHourlyUsage);
  assert.equal(web.summary.totalTokens, 100);
  assert.equal(web.heatmapDailyUsage.length, 2);
  assert.ok(web.metricTrends);
  assert.equal('metricTrends' in local, false);
  for (const host of [browser, desktop]) {
    const empty = host.buildDashboardDataFromDataset({ ...dataset, dailyRows: [] }, 2, range);
    assert.equal(empty.summary.totalTokens, 0);
  }
});

test('only the browser applies the read-only demo clock to day and hour boundaries', t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const referenceTime = '2026-10-17T02:00:00Z';
  const textContent = JSON.stringify({ schemaVersion: 1, readOnly: true, referenceTime, exportedAt: referenceTime });
  const previous = globalThis.document;
  globalThis.document = { getElementById: id => id === 'quotern-demo' ? { textContent } : null };
  t.after(() => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  const web = browser.buildDashboardDataFromDataset(dataset, 1);
  const local = desktop.buildDashboardDataFromDataset(dataset, 1);
  assert.equal(web.rangeDailyUsage[0].date, range.start);
  assert.equal(web.todayHourlyUsage.length, 11);
  assert.equal(local.rangeDailyUsage[0].date, range.end);
  assert.equal(local.todayHourlyUsage.length, 15);
});
