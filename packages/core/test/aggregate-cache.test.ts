import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AggregateCache, touchedLocalDates } from '../src/aggregate-cache.js';
import { aggregateDaily, aggregateUsageSummary } from '../src/aggregate.js';
import { usageReportTotals } from '../src/usage-report.js';
import {
  BucketStore,
  createAggregateCache,
  createApplyAfterSync,
} from '../src/server/state.js';
import type { SyncResult } from '../src/sync/index.js';
import { addLocalDays, localDateNow } from '../src/timezone.js';
import type { QueueBucket } from '../src/types.js';
import { applyManualPricing, applyRemotePricingOverlay, resetPricingRuntime } from '../src/pricing/index.js';

function makeRow(
  hourStart: string,
  totalTokens: number,
  source = 'codex',
  model = 'gpt-5',
  project = 'quotern',
): QueueBucket {
  return {
    hour_start: hourStart,
    source,
    model,
    project,
    input_tokens: totalTokens,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: totalTokens,
    conversation_count: 1,
  };
}

test('priced request evidence preserves the same small amounts as an equivalent legacy bucket', t => {
  t.after(resetPricingRuntime);
  applyRemotePricingOverlay({ exact: { 'micro-price': { input: 0.004, output: 0.008, cache_read: 0.0004, cache_write: 0.005 } } });
  const date = localDateNow();
  const rows = Array.from({ length: 100 }, (_, index) => makeRow(date + 'T04:00:00Z', 1, 'claude', 'micro-price', 'p' + index));
  const annotated = rows.map((row, i) => ({ ...row, pricing_requests: [{
    id: 'event-' + i, timestamp: row.hour_start, requestInputTokens: 1,
    input_tokens: 1, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
  }] }));
  for (const input of [rows, annotated]) {
    assert.equal(usageReportTotals(input).knownCostUsd, 0.0000004);
    assert.equal(aggregateDaily(input, 1, date).days[0]?.costUsd, 0.0000004);
    assert.equal(aggregateUsageSummary(input, date).totalCostUsd, 0.0000004);
  }
});

test('cold, sealed and reopened summaries round only after combining historical and live model costs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-sealed-cost-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const today = localDateNow();
  const since = addLocalDays(today, -2);
  const rows = [-2, -1, 0].map(days => ({
    ...makeRow(addLocalDays(today, days) + 'T04:00:00Z', 1, 'cursor', 'small-cost'),
    reported_cost_usd: 0.000000002,
  }));
  const verify = (cache: AggregateCache) => {
    const totals = cache.getUsageSummary(rows, since);
    assert.equal(totals.totalCostUsd, 0.00000001);
    assert.equal(totals.bySource[0]?.costUsd, totals.totalCostUsd);
    assert.equal(totals.bySource[0]?.models[0]?.costUsd, totals.totalCostUsd);
    assert.equal(totals.todayCostUsd, 0);
    const breakdown = cache.getModelBreakdown(rows, 3, since);
    assert.equal(breakdown.models[0]?.costUsd, totals.totalCostUsd);
    assert.equal(breakdown.projects[0]?.costUsd, totals.totalCostUsd);
    assert.equal(breakdown.projects[0]?.models[0]?.costUsd, totals.totalCostUsd);
    assert.deepEqual(cache.getDaily(rows, 3, since), aggregateDaily(rows, 3, since));
  };
  const cache = new AggregateCache(dir);
  verify(cache);
  await cache.rebuildFromRows(rows);
  assert.equal(cache.sealedDayCount(), 2);
  verify(cache);
  const reopened = new AggregateCache(dir);
  await reopened.ensureLoaded();
  assert.equal(reopened.sealedDayCount(), 2);
  verify(reopened);
});

test('a sealed source-reported charge with no measured tokens survives summary aggregation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-sealed-charge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const yesterday = addLocalDays(localDateNow(), -1);
  const rows = [{
    ...makeRow(yesterday + 'T04:00:00Z', 0, 'cursor', 'charge'),
    reported_cost_usd: 0.25,
  }];
  const cache = new AggregateCache(dir);
  const cold = cache.getUsageSummary(rows, yesterday);
  assert.equal(cold.totalCostUsd, 0.25);
  assert.equal(cold.totalTokens, 0);
  await cache.rebuildFromRows(rows);
  assert.equal(cache.sealedDayCount(), 1);
  assert.deepEqual(cache.getUsageSummary(rows, yesterday), cold);
});

test('touchedLocalDates collects unique local dates', () => {
  const today = localDateNow();
  const yesterday = addLocalDays(today, -1);
  const dates = touchedLocalDates([
    makeRow(`${yesterday}T02:00:00.000Z`, 10),
    makeRow(`${yesterday}T08:00:00.000Z`, 20),
  ]);
  assert.ok(dates.length >= 1);
});

test('a price rebuild groups history once rather than rescanning all days for each date', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-agg-linear-prices-'));
  try {
    let timestampReads = 0;
    const rows: QueueBucket[] = [];
    for (let day = 1; day <= 40; day++) for (let bucket = 0; bucket < 30; bucket++) {
      const value = `${addLocalDays(localDateNow(), -day)}T04:00:00.000Z`;
      const row = makeRow(value, 10);
      Object.defineProperty(row, 'hour_start', { enumerable: true, get: () => { timestampReads++; return value; } });
      rows.push(row);
    }
    const cache = new AggregateCache(dir);
    await cache.rebuildFromRows(rows);
    assert.equal(cache.sealedDayCount(), 40);
    assert.ok(timestampReads < rows.length * 20, `history revisited ${timestampReads} timestamps for ${rows.length} rows`);
    assert.equal(cache.getDaily(rows, 90, '1970-01-01').days.reduce((sum, day) => sum + day.tokens, 0), 12000);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a newer empty rebuild wins over a cold historical rebuild already reading disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-agg-rebuild-generation-'));
  try {
    const rows = [makeRow(`${addLocalDays(localDateNow(), -1)}T04:00:00.000Z`, 100)];
    await new AggregateCache(dir).rebuildFromRows(rows);
    const cache = new AggregateCache(dir);
    await Promise.all([cache.rebuildFromRows(rows), cache.rebuildFromRows([])]);
    assert.equal(cache.sealedDayCount(), 0);
    const saved = JSON.parse(await readFile(join(dir, 'cache/daily-sealed.json'), 'utf8'));
    assert.deepEqual(saved.days, {});
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('historical reads stay complete while a pricing invalidation awaits recalculation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-agg-price-pending-'));
  try {
    const yesterday = addLocalDays(localDateNow(), -1);
    const rows = [makeRow(`${yesterday}T04:00:00.000Z`, 1_000_000, 'codex', 'custom-model')];
    const cache = new AggregateCache(dir);
    await cache.rebuildFromRows(rows);
    applyManualPricing({ version: 1, models: { 'custom-model': { input: 5 } } });
    assert.equal(cache.getDaily(rows, 7, '1970-01-01').days[0]?.costUsd, 5);
    await cache.ensureLoaded();
    assert.equal(cache.getDaily(rows, 7, '1970-01-01').days[0]?.tokens, 1_000_000);
    assert.equal(cache.getHourly(rows, 7, '1970-01-01').hours[0]?.costUsd, 5);
    assert.equal(cache.getModelBreakdown(rows, 7, '1970-01-01').models[0]?.costUsd, 5);
    assert.equal(cache.getUsageSummary(rows, '1970-01-01').totalCostUsd, 5);
  } finally { resetPricingRuntime(); await rm(dir, { recursive: true, force: true }); }
});

test('AggregateCache seals history and serves daily without rescanning today-only changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-agg-cache-'));
  try {
    const today = localDateNow();
    const yesterday = addLocalDays(today, -1);
    const twoDaysAgo = addLocalDays(today, -2);

    const rows = [
      makeRow(`${twoDaysAgo}T04:00:00.000Z`, 100),
      makeRow(`${yesterday}T04:00:00.000Z`, 200),
      makeRow(`${today}T04:00:00.000Z`, 50),
    ];

    const cache = new AggregateCache(dir);
    await cache.rebuildFromRows(rows);
    assert.ok(cache.sealedDayCount() >= 1);

    const daily = cache.getDaily(rows, 30, '1970-01-01T00:00:00.000Z');
    const dates = daily.days.map((d) => d.date);
    assert.ok(dates.includes(yesterday) || dates.includes(twoDaysAgo));
    assert.ok(dates.includes(today));

    const before = cache.sealedDayCount();
    // Today-only apply must not grow sealed history.
    await cache.onBucketsChanged(rows, [
      makeRow(`${today}T06:00:00.000Z`, 75),
    ]);
    assert.equal(cache.sealedDayCount(), before);

    const raw = await readFile(join(dir, 'cache', 'daily-sealed.json'), 'utf8');
    assert.ok(raw.includes('"version":9'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('AggregateCache reseals only touched historical dates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-agg-reseal-'));
  try {
    const today = localDateNow();
    const yesterday = addLocalDays(today, -1);

    const rows = [makeRow(`${yesterday}T04:00:00.000Z`, 100)];
    const cache = new AggregateCache(dir);
    await cache.rebuildFromRows(rows);

    const updated = [makeRow(`${yesterday}T04:00:00.000Z`, 999)];
    await cache.onBucketsChanged(updated, updated);

    const daily = cache.getDaily(updated, 7, '1970-01-01T00:00:00.000Z');
    const y = daily.days.find((d) => d.date === yesterday);
    assert.ok(y);
    assert.equal(y.tokens, 999);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('startup repairs a historical day missing from a nonempty sealed cache', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-agg-startup-gap-'));
  try {
    const today = localDateNow();
    const twoDaysAgo = addLocalDays(today, -2);
    const missingDay = addLocalDays(today, -3);
    const existing = makeRow(`${twoDaysAgo}T04:00:00.000Z`, 100);
    const missing = makeRow(`${missingDay}T04:00:00.000Z`, 200);

    await new AggregateCache(dir).rebuildFromRows([existing]);
    const cache = await createAggregateCache(dir, [existing, missing]);
    const daily = cache.getDaily([existing, missing], 7, '1970-01-01T00:00:00.000Z');
    assert.equal(daily.days.find((day) => day.date === missingDay)?.tokens, 200);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resealing multiple dates reads unrelated history only once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-agg-batch-'));
  try {
    const today = localDateNow();
    const dates = [1, 2, 3, 4].map(days => addLocalDays(today, -days));
    const rows = dates.map(date => makeRow(`${date}T04:00:00Z`, 10));
    const cache = new AggregateCache(dir);
    await cache.rebuildFromRows(rows);
    let reads = 0;
    const unchanged = rows[0]!;
    const snapshot = [
      { ...unchanged, get hour_start() { reads++; return unchanged.hour_start; } },
      ...rows.slice(1, 3).map(row => ({ ...row, input_tokens: 20, total_tokens: 20 })),
    ];
    // The fourth historical bucket disappeared from the recovery projection.
    await cache.onBucketsChanged(snapshot, [...snapshot.slice(1), rows[3]!]);
    assert.ok(reads <= 1, `untouched row timestamp read ${reads} times`);
    const daily = cache.getDaily(snapshot, 7, '1970-01-01T00:00:00Z').days;
    assert.deepEqual(dates.map(date => daily.find(day => day.date === date)?.tokens), [10, 20, 20, undefined]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const operation of ['incremental', 'rebuild', 'reprice', 'clear'] as const) {
  test(`an overlapping ${operation} publishes the complete newest history`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tud-agg-overlap-'));
    try {
      const day = (offset: number, tokens: number) => makeRow(
        `${addLocalDays(localDateNow(), -offset)}T04:00:00Z`, tokens, 'codex', 'custom-model',
      );
      const original = [day(1, 1_000_000), day(2, 1_000_000)];
      const first = [day(1, 2_000_000), original[1]!];
      const latest = [first[0]!, day(2, 3_000_000)];
      const cache = new AggregateCache(dir);
      await cache.rebuildFromRows(original);
      const pending = cache.onBucketsChanged(first, [first[0]!]);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(cache.getUsageSummary([], '1970-01-01').totalTokens, 2_000_000);
      if (operation === 'clear') await cache.clear();
      else if (operation === 'incremental') await cache.onBucketsChanged(latest, [latest[1]!]);
      else {
        if (operation === 'reprice') applyManualPricing({ version: 1, models: { 'custom-model': { input: 5 } } });
        await cache.rebuildFromRows(latest);
      }
      await pending;
      const restored = new AggregateCache(dir);
      await restored.ensureLoaded();
      for (const instance of [cache, restored]) {
        const summary = instance.getUsageSummary([], '1970-01-01');
        assert.equal(summary.totalTokens, operation === 'clear' ? 0 : 5_000_000);
        if (operation === 'reprice') assert.equal(summary.totalCostUsd, 25);
      }
    } finally {
      resetPricingRuntime();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('resuming after several days seals every recorded day in the gap', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-agg-multi-day-gap-'));
  try {
    const today = localDateNow();
    const firstDay = addLocalDays(today, -5);
    const missedDays = [addLocalDays(today, -4), addLocalDays(today, -2)];
    const first = makeRow(`${firstDay}T04:00:00.000Z`, 100);
    const missed = missedDays.map((date, index) =>
      makeRow(`${date}T04:00:00.000Z`, (index + 2) * 100),
    );
    await new AggregateCache(dir).rebuildFromRows([first]);

    const path = join(dir, 'cache', 'daily-sealed.json');
    const saved = JSON.parse(await readFile(path, 'utf8')) as { sealedAsOf: string };
    saved.sealedAsOf = firstDay;
    await writeFile(path, JSON.stringify(saved));

    const cache = new AggregateCache(dir);
    await cache.onBucketsChanged([first, ...missed]);
    const daily = cache.getDaily([first, ...missed], 7, '1970-01-01T00:00:00.000Z');
    for (const [index, date] of missedDays.entries()) {
      assert.equal(daily.days.find((day) => day.date === date)?.tokens, (index + 2) * 100);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('AggregateCache merge keeps 8-decimal costs so two 4.516 days do not become 9.04', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-agg-cost-'));
  try {
    const today = localDateNow();
    const yesterday = addLocalDays(today, -1);
    const twoDaysAgo = addLocalDays(today, -2);

    const rows: QueueBucket[] = [
      {
        hour_start: `${twoDaysAgo}T04:00:00.000Z`,
        source: 'cursor',
        model: 'composer-1',
        project: 'quotern',
        input_tokens: 0,
        output_tokens: 0,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        reasoning_output_tokens: 0,
        total_tokens: 1,
        conversation_count: 1,
        reported_cost_usd: 4.516,
      },
      {
        hour_start: `${yesterday}T04:00:00.000Z`,
        source: 'cursor',
        model: 'composer-1',
        project: 'quotern',
        input_tokens: 0,
        output_tokens: 0,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        reasoning_output_tokens: 0,
        total_tokens: 1,
        conversation_count: 1,
        reported_cost_usd: 4.516,
      },
    ];

    const cache = new AggregateCache(dir);
    await cache.rebuildFromRows(rows);
    const breakdown = cache.getModelBreakdown(
      rows,
      30,
      '1970-01-01T00:00:00.000Z',
    );
    assert.equal(breakdown.models.length, 1);
    assert.equal(breakdown.models[0]?.costUsd, 9.032);
    assert.notEqual(breakdown.models[0]?.costUsd, 9.04);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function emptySyncResult(): SyncResult {
  return {
    source: 'codex',
    eventsParsed: 0,
    filesProcessed: 0,
    bucketsWritten: 0,
    writtenBuckets: [],
  };
}

test('empty sync seals every unsealed day after the calendar rolls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-agg-empty-seal-'));
  try {
    const today = localDateNow();
    const yesterday = addLocalDays(today, -1);
    const twoDaysAgo = addLocalDays(today, -2);
    const fourDaysAgo = addLocalDays(today, -4);
    const fiveDaysAgo = addLocalDays(today, -5);
    const rows = [
      makeRow(`${fiveDaysAgo}T04:00:00.000Z`, 50),
      makeRow(`${fourDaysAgo}T04:00:00.000Z`, 80),
      makeRow(`${twoDaysAgo}T04:00:00.000Z`, 120),
      makeRow(`${yesterday}T04:00:00.000Z`, 200),
    ];

    await new AggregateCache(dir).rebuildFromRows(rows);
    const path = join(dir, 'cache', 'daily-sealed.json');
    const saved = JSON.parse(await readFile(path, 'utf8')) as {
      sealedAsOf: string;
      days: Record<string, unknown>;
    };
    // Last seal ran while fourDaysAgo was still "today", then the process
    // stayed up with no new buckets.
    saved.sealedAsOf = fourDaysAgo;
    delete saved.days[fourDaysAgo];
    delete saved.days[twoDaysAgo];
    delete saved.days[yesterday];
    await writeFile(path, JSON.stringify(saved));

    const cache = new AggregateCache(dir);
    await cache.ensureLoaded();
    const store = new BucketStore();
    store.apply(rows);
    const before = cache.getDaily(store.getRows(), 7, '1970-01-01T00:00:00.000Z');
    assert.equal(before.days.find((day) => day.date === fiveDaysAgo)?.tokens, 50);
    assert.equal(before.days.find((day) => day.date === fourDaysAgo), undefined);
    assert.equal(before.days.find((day) => day.date === yesterday), undefined);

    const apply = createApplyAfterSync({
      getBucketStore: () => store,
      getAggregateCache: () => cache,
    });
    await apply([emptySyncResult()]);

    const after = cache.getDaily(store.getRows(), 7, '1970-01-01T00:00:00.000Z');
    assert.equal(after.days.find((day) => day.date === fiveDaysAgo)?.tokens, 50);
    assert.equal(after.days.find((day) => day.date === fourDaysAgo)?.tokens, 80);
    assert.equal(after.days.find((day) => day.date === twoDaysAgo)?.tokens, 120);
    assert.equal(after.days.find((day) => day.date === yesterday)?.tokens, 200);
    assert.equal(cache.needsCalendarSeal(), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('empty sync leaves days already sealed through today in place', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-agg-empty-noop-'));
  try {
    const today = localDateNow();
    const yesterday = addLocalDays(today, -1);
    const rows = [makeRow(`${yesterday}T04:00:00.000Z`, 200)];
    const cache = new AggregateCache(dir);
    await cache.rebuildFromRows(rows);
    const sealed = cache.sealedDayCount();
    const store = new BucketStore();
    store.apply(rows);

    const apply = createApplyAfterSync({
      getBucketStore: () => store,
      getAggregateCache: () => cache,
    });
    await apply([emptySyncResult()]);

    const daily = cache.getDaily(store.getRows(), 7, '1970-01-01T00:00:00.000Z');
    assert.equal(cache.sealedDayCount(), sealed);
    assert.equal(daily.days.find((day) => day.date === yesterday)?.tokens, 200);
    assert.equal(cache.needsCalendarSeal(), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cold and warm summaries distinguish unpriced usage today from sealed history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-summary-cost-'));
  try {
    applyRemotePricingOverlay({ exact: { 'free-summary': { input: 0 }, 'missing-summary': {} } });
    const today = localDateNow();
    const rows = [
      makeRow(`${addLocalDays(today, -1)}T04:00:00.000Z`, 77, 'claude', 'missing-summary'),
      makeRow(`${today}T04:00:00.000Z`, 30, 'claude', 'free-summary'),
      makeRow(`${today}T04:00:00.000Z`, 12, 'claude', 'missing-summary'),
    ];
    const cache = new AggregateCache(dir);
    const cold = cache.getUsageSummary(rows, '1970-01-01');
    await cache.rebuildFromRows(rows);
    for (const summary of [cold, cache.getUsageSummary(rows, '1970-01-01')]) {
      assert.equal(summary.todayTokens, 42);
      assert.equal(summary.todayUnpricedTokens, 12);
      assert.equal(summary.todayCostUsd, 0);
    }
  } finally {
    resetPricingRuntime();
    await rm(dir, { recursive: true, force: true });
  }
});

test('AggregateCache invalidates legacy v7 sealed cache so historical daily and hourly responses keep unpricedTokens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-agg-v7-upgrade-'));
  try {
    applyRemotePricingOverlay({
      exact: {
        'priced-millicent-model': { input: 100, output: 0 },
        'unpriced-cache-model': {},
      },
    });
    const today = localDateNow();
    const yesterday = addLocalDays(today, -1);
    const rows: QueueBucket[] = [
      makeRow(`${yesterday}T04:00:00.000Z`, 10, 'claude', 'priced-millicent-model'),
      makeRow(`${yesterday}T04:00:00.000Z`, 12, 'claude', 'unpriced-cache-model'),
    ];

    // Seed a legacy version 7 cache file missing unpricedTokens.
    const bootstrap = new AggregateCache(dir);
    await bootstrap.rebuildFromRows(rows);
    const path = join(dir, 'cache', 'daily-sealed.json');
    const staleV7 = JSON.parse(await readFile(path, 'utf8')) as {
      version: number;
      days: Record<string, { daily: { unpricedTokens?: number }; hourly: Array<{ unpricedTokens?: number }> }>;
    };
    staleV7.version = 7;
    if (staleV7.days[yesterday]) {
      delete staleV7.days[yesterday].daily.unpricedTokens;
      for (const h of staleV7.days[yesterday].hourly) delete h.unpricedTokens;
    }
    await writeFile(path, JSON.stringify(staleV7));

    const upgraded = await createAggregateCache(dir, rows);
    const daily = upgraded.getDaily(rows, 7, '1970-01-01T00:00:00.000Z');
    const hourly = upgraded.getHourly(rows, 7, '1970-01-01T00:00:00.000Z');
    const yDaily = daily.days.find((d) => d.date === yesterday);
    const yHourly = hourly.hours.find((h) => h.date === yesterday);
    assert.equal(yDaily?.unpricedTokens, 12);
    assert.equal(yDaily?.costUsd, 0.001);
    assert.equal(yHourly?.unpricedTokens, 12);

    const saved = JSON.parse(await readFile(path, 'utf8')) as { version: number };
    assert.equal(saved.version, 9);
  } finally {
    resetPricingRuntime();
    await rm(dir, { recursive: true, force: true });
  }
});

test('reopening reconciles changed and removed dates, even when already sealed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-seals-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = makeRow('2025-01-02T00:00:00Z', 100);
  await createAggregateCache(dir, [first, makeRow('2025-01-03T00:00:00Z', 70)]);
  const rows = [makeRow(first.hour_start, 130)];
  const restored = await createAggregateCache(dir, rows);
  assert.equal(restored.getUsageSummary(rows, '2025-01-01').totalTokens, 130);
  assert.deepEqual(restored.getDaily(rows, 1, '2025-01-01', {fromDate:'2025-01-01',toDate:'2025-01-03'}).days.map(d => d.tokens), [130]);
});
