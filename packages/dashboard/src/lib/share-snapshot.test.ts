import assert from 'node:assert/strict';
import test from 'node:test';
import { dailyModelKey } from 'quotern-core/daily-model-key';
import { addLocalDays, localDateNow } from 'quotern-core/timezone';
import { registerMessages } from 'quotern-i18n';
import { shareMessages } from '../i18n/share-messages.ts';
import type { UsageDataset } from './api.ts';
import { buildDashboardDataFromDataset } from './dashboard-data.ts';
import { buildShareDataFromDataset, buildShareSnapshot } from './share-snapshot.ts';

const today = localDateNow();
registerMessages(shareMessages);
const yesterday = addLocalDays(today, -1);
const olderDay = addLocalDays(today, -15);
const dataset: UsageDataset = {
  summary: {
    totalTokens: 3100, totalCostUsd: 31, todayTokens: 100,
    todayCostUsd: 1, statsSince: olderDay, bySource: [],
  },
  syncStatus: null,
  projectRows: [],
  dailyRows: [[olderDay, 2000], [yesterday, 1000], [today, 100]].map(([date, tokens]) => ({
    date: String(date), tokens: Number(tokens), costUsd: Number(tokens) / 100,
    models: {
      [dailyModelKey('codex', 'gpt-5')]: Number(tokens) * 0.7,
      [dailyModelKey('claude', 'sonnet')]: Number(tokens) * 0.3,
    },
  })),
  hourlyRows: [[yesterday, 1000], [today, 100]].flatMap(([date, tokens]) => [
    { date: String(date), hour: 0, source: 'codex', tokens: Number(tokens) * 0.7, costUsd: Number(tokens) * 0.007,
      inputTokens: Number(tokens) * 0.5, outputTokens: Number(tokens) * 0.2, cachedInputTokens: 0 },
    { date: String(date), hour: 0, source: 'claude', tokens: Number(tokens) * 0.3, costUsd: Number(tokens) * 0.003,
      inputTokens: Number(tokens) * 0.2, outputTokens: Number(tokens) * 0.1, cachedInputTokens: 0 },
  ]),
  modelRows: [
    { source: 'codex', model: 'gpt-5', tokens: 2170, costUsd: 21.7, pct: 70 },
    { source: 'claude', model: 'sonnet', tokens: 930, costUsd: 9.3, pct: 30 },
  ],
};

test('sharing a custom historical day retains its label and hourly date', () => {
  const dateRange = { start: yesterday, end: yesterday };
  const data = buildDashboardDataFromDataset(dataset, 1, dateRange);
  const result = buildShareSnapshot(data, { rangeDays: 1, selectedDate: null, selectedSources: [], dateRange });
  assert.equal(result.summary.totalTokens, 1000);
  assert.equal(result.rangeLabel, yesterday);
});

test('share Agent filter keeps totals, model ranking and badges in the same scope', () => {
  const data = buildDashboardDataFromDataset(dataset, 30);
  const before = structuredClone(data);
  const result = buildShareSnapshot(data, { rangeDays: 30, selectedDate: null, selectedSources: ['codex'] });
  assert.equal(result.summary.totalTokens, 2170);
  assert.equal(result.details.trend, undefined, 'hide proportional estimates without daily Agent evidence');
  assert.equal(result.summary.totalCostUsd, 21.7);
  assert.deepEqual(result.details.sources, ['codex']);
  assert.deepEqual(result.details.models.map(({ model, tokens }) => ({ model, tokens })), [{ model: 'gpt-5', tokens: 2170 }]);
  assert.deepEqual(data, before, 'sharing must not mutate the main dashboard data');
});

test('sharing a selected Agent uses real daily amounts and keeps days without activity', () => {
  const data = buildDashboardDataFromDataset(dataset, 30);
  const range = { start: addLocalDays(today, -2), end: today };
  const result = buildShareSnapshot(data, { rangeDays: 3, selectedDate: null, selectedSources: ['codex'] }, 'en', {
    range, rows: [
      { key: yesterday, tokens: 700, inputTokens: 691, outputTokens: 9, knownCostUsd: 0.12 },
      { key: today, tokens: 70, inputTokens: 1, outputTokens: 69, knownCostUsd: 0.37 },
    ],
  });
  assert.deepEqual(result.details.trend, {
    totalTokens: [0, 700, 70], inputTokens: [0, 691, 1], outputTokens: [0, 9, 69], costUsd: [0, 0.12, 0.37],
  });
});

test('daily sparklines distinguish gaps in collection from days with no usage', () => {
  const range = { start: addLocalDays(today, -2), end: today };
  const filters = { rangeDays: 3, selectedDate: null, selectedSources: [] };
  const data = buildDashboardDataFromDataset(dataset, 3);
  const sparse = buildShareSnapshot(data, filters);
  assert.deepEqual(sparse.details.trend?.totalTokens, [0, 1000, 100]);
  const limited = buildShareSnapshot(data, filters, 'en', { rows: [], range, limited: true });
  assert.equal(limited.details.trend, undefined);
  assert.equal(buildShareSnapshot({ ...data, availableFromDate: yesterday }, filters).details.trend, undefined);
});

test('share preserves a heatmap day instead of exporting its enclosing range', () => {
  const webData = buildDashboardDataFromDataset(dataset, 30);
  const { metricTrends: _webTrends, ...desktopData } = webData;
  const filters = { rangeDays: 30, selectedDate: yesterday, selectedSources: ['codex'] };
  const result = buildShareSnapshot(desktopData, filters);
  assert.deepEqual(result, buildShareSnapshot(webData, filters));
  assert.equal(result.summary.totalTokens, 700);
  assert.equal(result.summary.totalCostUsd, 7);
  assert.equal(result.rangeLabel, yesterday);
  assert.deepEqual(result.details.models.map(({ model, tokens }) => ({ model, tokens })), [{ model: 'gpt-5', tokens: 700 }]);
});

test('today share uses only today hourly usage and keeps an absent Agent filter empty', () => {
  const data = buildDashboardDataFromDataset(dataset, 1);
  const result = buildShareSnapshot(data, { rangeDays: 1, selectedDate: null, selectedSources: ['codex'] });
  assert.equal(result.summary.totalTokens, 70);
  const empty = buildShareSnapshot(data, { rangeDays: 1, selectedDate: null, selectedSources: ['cursor'] });
  assert.equal(empty.summary.totalTokens, 0);
  assert.deepEqual(empty.details.models, []);
  assert.deepEqual(empty.details.sources, ['cursor']);
});

test('all Agents share includes every active Agent and the full selected range', () => {
  const data = buildDashboardDataFromDataset(dataset, 30);
  const result = buildShareSnapshot(data, { rangeDays: 30, selectedDate: null, selectedSources: [] });
  assert.equal(result.summary.totalTokens, 3100);
  assert.deepEqual(result.details.sources, ['codex', 'claude']);
  assert.equal(result.details.models.length, 2);
});

test('an empty share dataset stays empty even when the dashboard converter has a sample fallback', () => {
  const data = buildShareDataFromDataset({ ...dataset, dailyRows: [], hourlyRows: [], modelRows: [] }, 7);
  const result = buildShareSnapshot(data, { rangeDays: 7, selectedDate: null, selectedSources: [] });
  assert.equal(result.summary.totalTokens, 0);
  assert.equal(result.summary.totalCostUsd, 0);
  assert.deepEqual(result.details.models, []);
  assert.deepEqual(result.details.sources, []);
});

test('a selected Agent alias remains consistent after the API changes its source spelling', () => {
  const data = buildDashboardDataFromDataset(dataset, 30);
  const result = buildShareSnapshot(data, { rangeDays: 30, selectedDate: null, selectedSources: ['claude-code'] });
  assert.equal(result.summary.totalTokens, 930);
  assert.deepEqual(result.details.sources, ['claude']);
  assert.deepEqual(result.details.models.map(({ model, tokens }) => ({ model, tokens })), [{ model: 'sonnet', tokens: 930 }]);
  const duplicate = buildShareSnapshot(data, { rangeDays: 30, selectedDate: null, selectedSources: ['claude-code', 'claude'] });
  assert.deepEqual(duplicate.details.sources, ['claude']);
});

test('share export labels follow locale without changing selected data or dates', () => {
  const data = buildDashboardDataFromDataset(dataset, 30);
  const filters = { rangeDays: 30, selectedDate: null, selectedSources: [] };
  const inChinese = buildShareSnapshot(data, filters);
  const inEnglish = buildShareSnapshot(data, filters, 'en');
  assert.equal(inEnglish.rangeLabel, 'Last 30 days');
  assert.deepEqual(inEnglish.summary, inChinese.summary);
  assert.deepEqual(inEnglish.details, inChinese.details);

  const dateFilters = { ...filters, selectedDate: yesterday, dateRange: { start: yesterday, end: yesterday } };
  const inJapanese = buildShareSnapshot(data, dateFilters, 'ja');
  assert.equal(inJapanese.rangeLabel, yesterday);
  assert.equal(inJapanese.summary.totalTokens, 1000);
});
