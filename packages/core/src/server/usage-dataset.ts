import type { Hono } from 'hono';
import { aggregateDaily, aggregateHourly, aggregateModelBreakdown, aggregateUsageSummary } from '../aggregate.js';
import { resolveLocalCollectSince } from '../config.js';
import { previousRollingRange, type DashboardDateRange } from '../dashboard-range.js';
import { demoMetadata } from '../demo/types.js';
import { loadCursors } from '../queue/index.js';
import type { QueueBucket } from '../types.js';
import { isCalendarDate, localDateDaysAgo, localDateNow } from '../timezone.js';
import { validTimeBounds, type UsageBounds } from '../usage-window.js';
import { buildSyncStatus, getHookStatus, type LocalApiDeps } from './state.js';

function parseQuery(raw: string, now: Date) {
  if (!raw || raw.length > 2048) throw new Error('Invalid dataset query');
  const input = JSON.parse(raw);
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k => !/^(daily|hourly|breakdown)(Days|Range)$/.test(k))) throw new Error('Invalid fields');
  function window(key: string) {
    const days = input[key + 'Days'];
    // A saved calendar selection can age while the app stays open. The
    // lookback is only a hint, capped like the individual endpoints below.
    if (!Number.isSafeInteger(days) || days < 1) throw new Error('Invalid days');
    const range: DashboardDateRange | undefined = input[key + 'Range'];
    let bounds: UsageBounds | undefined;
    if (range !== undefined) {
      if (!range || !isCalendarDate(range.start) || !isCalendarDate(range.end) || range.start > range.end ||
          range.end > localDateNow(undefined, now)) throw new Error('Invalid date');
      if (range.fromTime !== undefined || range.toTime !== undefined) {
        if (!validTimeBounds(range) || Date.parse(range.toTime!) - Date.parse(range.fromTime!) !== 86_400_000) throw new Error('Invalid window');
        bounds = { fromTime: range.fromTime, toTime: range.toTime };
      } else bounds = { fromDate: range.start, toDate: range.end };
    }
    return { days: Math.min(365, days), bounds, range };
  }
  return { daily: window('daily'), hourly: window('hourly'), breakdown: window('breakdown') };
}

async function readDiagnostics(deps: LocalApiDeps) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.all([deps.getHookStatus?.() ?? getHookStatus(deps.dataDir), loadCursors(deps.dataDir)]),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 75); }),
    ]);
  } catch {
    // Diagnostics are optional. Keep the last committed usage available.
    return null;
  } finally { clearTimeout(timer); }
}

export function registerUsageDataset(app: Hono, deps: LocalApiDeps, demoNow?: Date): void {
  // Both rolling windows move on each refresh. Select a superset once per
  // snapshot and UTC day, then apply exact half-open bounds in the aggregators.
  const recent = new WeakMap<QueueBucket[], { floor: number; rows: QueueBucket[] }>();
  function rollingRows(rows: QueueBucket[], previousStart: string) {
    const floor = Math.floor(Date.parse(previousStart) / 86_400_000) * 86_400_000;
    const hit = recent.get(rows);
    if (hit?.floor === floor) return hit.rows;
    const selected = rows.filter(row => Date.parse(row.hour_start) >= floor);
    if (Object.isFrozen(rows)) recent.set(rows, { floor, rows: selected });
    return selected;
  }

  app.get('/functions/tud-usage-dataset', async c => {
    let query;
    try {
      const params = new URL(c.req.url).searchParams;
      if (params.size !== 1) throw new Error('Invalid arguments');
      query = parseQuery(params.get('query') ?? '', demoNow ?? new Date());
    } catch {
      return c.json({ success: false, message: 'INVALID_DATASET_QUERY', data: null }, 400);
    }

    const cache = deps.demo ? undefined : deps.aggregateCache;
    await cache?.ensureLoaded();
    const diagnostics = deps.demo ? null : await readDiagnostics(deps);
    // No awaits from this point through serialization. All sections use one revision.
    const config = deps.getConfig();
    const rows = deps.bucketStore.getRows();
    const since = deps.bucketStore.reportSince(resolveLocalCollectSince(config));
    const syncStatus = deps.demo
      ? { lastSyncAt: deps.demo.lastSyncAt, statsSince: deps.demo.collectSince, sources: {}, demo: demoMetadata(deps.demo) }
      : diagnostics ? buildSyncStatus(config, rows, diagnostics[0], diagnostics[1].cursor?.lastError) : null;
    if (syncStatus) syncStatus.statsSince = deps.bucketStore.reportSince(syncStatus.statsSince);
    const summary = cache?.getUsageSummary(rows, since) ?? aggregateUsageSummary(rows, since, undefined, demoNow);
    const bounds = (w: typeof query.daily) => w.bounds ?? (demoNow ? {
      fromDate: localDateDaysAgo(w.days, undefined, demoNow), toDate: localDateNow(undefined, demoNow),
    } : undefined);
    const daily = cache?.getDaily(rows, query.daily.days, since, bounds(query.daily))
      ?? aggregateDaily(rows, query.daily.days, since, undefined, bounds(query.daily));
    const hourly = cache?.getHourly(rows, query.hourly.days, since, bounds(query.hourly))
      ?? aggregateHourly(rows, query.hourly.days, since, undefined, bounds(query.hourly));
    const current = query.breakdown.range;
    const rolling = current?.fromTime ? previousRollingRange(current) : undefined;
    const breakdownRows = rolling ? rollingRows(rows, rolling.fromTime!) : rows;
    const models = cache?.getModelBreakdown(breakdownRows, query.breakdown.days, since, bounds(query.breakdown))
      ?? aggregateModelBreakdown(breakdownRows, query.breakdown.days, since, undefined, bounds(query.breakdown));
    const window = rolling && current ? {
      dailyRows: aggregateDaily(breakdownRows, 2, since, undefined, current).days,
      hourlyRows: aggregateHourly(breakdownRows, 2, since, undefined, current).hours,
      previousHourlyRows: aggregateHourly(breakdownRows, 3, since, undefined, rolling).hours,
    } : undefined;
    c.header('Cache-Control', 'no-store');
    return c.json({ success: true, message: 'ok', data: {
      revision: deps.bucketStore.getRevision(), summary, syncStatus, dailyRows: daily.days, hourlyRows: hourly.hours,
      modelRows: models.models.filter(row => row.tokens > 0), projectRows: models.projects.filter(row => row.tokens > 0), window,
    } });
  });
}
