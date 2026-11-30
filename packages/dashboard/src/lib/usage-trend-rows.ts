import { addLocalDays, localDateAndHour } from 'quotern-core/timezone';
import type { UsageTrend, UsageTrendPoint } from 'quotern-core';
import type { DashboardDateRange } from 'quotern-core/dashboard-range';
import {
  DASHBOARD_HOURS,
  DASHBOARD_WEEKDAYS,
  type DashboardDailyUsageRow,
  type DashboardHourlyUsageRow,
  type DashboardMetricTrend,
  type DashboardMetricTrends,
  type DashboardUsageSummary,
} from './dashboard-mock-data.ts';
import { summarizeTrendRows } from './usage-filter.ts';

export interface SourceFilteredTrendCostMeta {
  costUsd: number | null;
  knownCostUsd: number;
  unpricedTokens: number;
  tokens: number;
}

export interface SourceFilteredTrendData {
  dailyRows: DashboardDailyUsageRow[];
  hourlyRows: DashboardHourlyUsageRow[];
  metricTrends: DashboardMetricTrends;
  cost: SourceFilteredTrendCostMeta;
}

function summarizeTrendCost(points: Array<UsageTrendPoint | undefined>): SourceFilteredTrendCostMeta {
  let tokens = 0;
  let knownCostUsd = 0;
  let unpricedTokens = 0;
  let hasUnknown = false;
  for (const point of points) {
    if (!point) continue;
    tokens += point.tokens;
    knownCostUsd += point.knownCostUsd;
    unpricedTokens += point.unpricedTokens;
    if (point.unpricedTokens > 0 || (point.tokens > 0 && point.costUsd === null)) {
      hasUnknown = true;
    }
  }
  return {
    costUsd: hasUnknown ? null : knownCostUsd,
    knownCostUsd,
    unpricedTokens,
    tokens,
  };
}

function weekdayForDate(value: string) {
  const date = new Date(`${value.slice(0, 10)}T00:00:00.000Z`);
  return DASHBOARD_WEEKDAYS[(date.getUTCDay() + 6) % 7];
}

function formatDateLabel(value: string) {
  const [, month = '', day = ''] = value.slice(0, 10).split('-');
  return `${Number(month)}/${Number(day)}`;
}

function emptyDailyRow(date: string): DashboardDailyUsageRow {
  return {
    day: weekdayForDate(date),
    date,
    dateLabel: formatDateLabel(date),
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    uncachedInputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    durationMinutes: 0,
  };
}

function trendPointToDailyRow(point: UsageTrendPoint): DashboardDailyUsageRow {
  const costUsd = point.knownCostUsd;
  const unpricedTokens = point.unpricedTokens > 0
    ? point.unpricedTokens
    : point.tokens > 0 && point.costUsd === null
      ? point.tokens
      : 0;
  return {
    day: weekdayForDate(point.key),
    date: point.key,
    dateLabel: formatDateLabel(point.key),
    inputTokens: point.inputTokens,
    cachedInputTokens: point.cacheReadTokens,
    cacheCreationInputTokens: point.cacheWriteTokens,
    uncachedInputTokens: point.inputTokens,
    outputTokens: point.outputTokens,
    totalTokens: point.tokens,
    costUsd,
    ...(unpricedTokens > 0 ? { unpricedTokens } : {}),
    durationMinutes: 0,
  };
}

function trendPointToHourlyRow(
  date: string,
  hour: number,
  point: UsageTrendPoint | undefined,
  hourLabel = DASHBOARD_HOURS[hour] ?? String(hour).padStart(2, '0'),
): DashboardHourlyUsageRow {
  const unpricedTokens = point
    ? (point.unpricedTokens > 0 ? point.unpricedTokens : point.tokens > 0 && point.costUsd === null ? point.tokens : 0)
    : 0;
  return {
    day: weekdayForDate(date),
    hour,
    hourLabel,
    inputTokens: point?.inputTokens ?? 0,
    cachedInputTokens: point?.cacheReadTokens ?? 0,
    outputTokens: point?.outputTokens ?? 0,
    totalTokens: point?.tokens ?? 0,
    costUsd: point?.knownCostUsd ?? 0,
    ...(unpricedTokens > 0 ? { unpricedTokens } : {}),
    durationMinutes: 0,
  };
}

function metricTrend(now: number, before: number): DashboardMetricTrend | null {
  return now > 0 && before > 0
    ? { changePct: ((now - before) / before) * 100, changeValue: now - before }
    : null;
}

function compareSummaries(
  current: DashboardUsageSummary,
  previous: DashboardUsageSummary,
  currentCost: SourceFilteredTrendCostMeta,
  previousCost: SourceFilteredTrendCostMeta,
): DashboardMetricTrends {
  return {
    inputTokens: metricTrend(current.inputTokens, previous.inputTokens),
    outputTokens: metricTrend(current.outputTokens, previous.outputTokens),
    totalTokens: metricTrend(current.totalTokens, previous.totalTokens),
    totalCostUsd:
      currentCost.costUsd === null || previousCost.costUsd === null
        ? null
        : metricTrend(current.totalCostUsd, previous.totalCostUsd),
  };
}

const NULL_TRENDS: DashboardMetricTrends = {
  inputTokens: null,
  outputTokens: null,
  totalTokens: null,
  totalCostUsd: null,
};

function buildRollingRows(
  byKey: Map<string, UsageTrendPoint>,
  range: DashboardDateRange,
): DashboardHourlyUsageRow[] {
  const from = Date.parse(range.fromTime!);
  const to = Date.parse(range.toTime!);
  const rows: DashboardHourlyUsageRow[] = [];
  for (let stamp = Math.floor(from / 3_600_000) * 3_600_000; stamp < to; stamp += 3_600_000) {
    const { date, hour } = localDateAndHour(new Date(stamp));
    const key = `${date}T${String(hour).padStart(2, '0')}`;
    const label = `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))} ${String(hour).padStart(2, '0')}:00`;
    rows.push(trendPointToHourlyRow(date, hour, byKey.get(key), label));
  }
  return rows;
}

function buildDailyRowsFromMap(
  byKey: Map<string, UsageTrendPoint>,
  startDate: string,
  endDate: string,
): DashboardDailyUsageRow[] {
  const rows: DashboardDailyUsageRow[] = [];
  for (let date = startDate; date <= endDate; date = addLocalDays(date, 1)) {
    const point = byKey.get(date);
    rows.push(point ? trendPointToDailyRow(point) : emptyDailyRow(date));
  }
  return rows;
}

/**
 * Project exact `/functions/tud-usage-trend` points for selected sources into
 * daily/hourly rows and period comparisons without scaling combined day costs.
 */
export function projectSourceFilteredTrend(opts: {
  currentTrend: UsageTrend;
  previousTrend?: UsageTrend;
  rangeDays: number;
  rangeStart: string;
  rangeEnd: string;
  hourly: boolean;
  upToHour: number;
  availableFromDate?: string;
  availableFromTime?: string;
  rollingRange?: DashboardDateRange | null;
  previousRollingRange?: DashboardDateRange | null;
}): SourceFilteredTrendData {
  const currentByKey = new Map(opts.currentTrend.points.map((point) => [point.key, point]));
  const previousByKey = new Map(
    (opts.previousTrend ?? opts.currentTrend).points.map((point) => [point.key, point]),
  );

  if (opts.rollingRange?.fromTime && opts.previousRollingRange?.fromTime) {
    const hourlyRows = buildRollingRows(currentByKey, opts.rollingRange);
    const dailyRows = buildDailyRowsFromMap(currentByKey, opts.rollingRange.start, opts.rollingRange.end);
    const currentPoints = Array.from(
      { length: Math.max(0, Math.ceil((Date.parse(opts.rollingRange.toTime!) - Math.floor(Date.parse(opts.rollingRange.fromTime!) / 3_600_000) * 3_600_000) / 3_600_000)) },
      (_, idx) => {
        const stamp = Math.floor(Date.parse(opts.rollingRange!.fromTime!) / 3_600_000) * 3_600_000 + idx * 3_600_000;
        const { date, hour } = localDateAndHour(new Date(stamp));
        return currentByKey.get(`${date}T${String(hour).padStart(2, '0')}`);
      },
    );
    const currentCost = summarizeTrendCost(currentPoints);
    const hideComparison =
      (opts.availableFromTime && Date.parse(opts.availableFromTime) > Date.parse(opts.previousRollingRange.fromTime)) ||
      (opts.availableFromDate && opts.previousRollingRange.start < opts.availableFromDate);
    if (hideComparison) {
      return { dailyRows, hourlyRows, metricTrends: NULL_TRENDS, cost: currentCost };
    }
    const previousHourly = buildRollingRows(previousByKey, opts.previousRollingRange);
    const previousPoints = Array.from(
      { length: Math.max(0, Math.ceil((Date.parse(opts.previousRollingRange.toTime!) - Math.floor(Date.parse(opts.previousRollingRange.fromTime!) / 3_600_000) * 3_600_000) / 3_600_000)) },
      (_, idx) => {
        const stamp = Math.floor(Date.parse(opts.previousRollingRange!.fromTime!) / 3_600_000) * 3_600_000 + idx * 3_600_000;
        const { date, hour } = localDateAndHour(new Date(stamp));
        return previousByKey.get(`${date}T${String(hour).padStart(2, '0')}`);
      },
    );
    const previousCost = summarizeTrendCost(previousPoints);
    return {
      dailyRows,
      hourlyRows,
      metricTrends: compareSummaries(
        summarizeTrendRows({ dailyRows: [], hourlyRows, hourly: true }),
        summarizeTrendRows({ dailyRows: [], hourlyRows: previousHourly, hourly: true }),
        currentCost,
        previousCost,
      ),
      cost: currentCost,
    };
  }

  if (opts.hourly) {
    const currentDate = opts.rangeEnd;
    const previousDate = addLocalDays(currentDate, -1);
    const maxHour = Math.min(Math.max(opts.upToHour, 0), 23);
    const currentPoints = Array.from({ length: maxHour + 1 }, (_, hour) =>
      currentByKey.get(`${currentDate}T${String(hour).padStart(2, '0')}`),
    );
    const hourlyRows = currentPoints.map((point, hour) =>
      trendPointToHourlyRow(currentDate, hour, point),
    );
    const dailyRows = buildDailyRowsFromMap(currentByKey, currentDate, currentDate);
    const currentCost = summarizeTrendCost(currentPoints);
    if (opts.availableFromDate && previousDate < opts.availableFromDate) {
      return { dailyRows, hourlyRows, metricTrends: NULL_TRENDS, cost: currentCost };
    }
    const previousPoints = Array.from({ length: maxHour + 1 }, (_, hour) =>
      previousByKey.get(`${previousDate}T${String(hour).padStart(2, '0')}`),
    );
    const previousHourly = previousPoints.map((point, hour) =>
      trendPointToHourlyRow(previousDate, hour, point),
    );
    const previousCost = summarizeTrendCost(previousPoints);
    return {
      dailyRows,
      hourlyRows,
      metricTrends: compareSummaries(
        summarizeTrendRows({ dailyRows: [], hourlyRows, hourly: true }),
        summarizeTrendRows({ dailyRows: [], hourlyRows: previousHourly, hourly: true }),
        currentCost,
        previousCost,
      ),
      cost: currentCost,
    };
  }

  const dailyRows = buildDailyRowsFromMap(currentByKey, opts.rangeStart, opts.rangeEnd);
  const currentPoints: Array<UsageTrendPoint | undefined> = [];
  for (let date = opts.rangeStart; date <= opts.rangeEnd; date = addLocalDays(date, 1)) {
    currentPoints.push(currentByKey.get(date));
  }
  const currentCost = summarizeTrendCost(currentPoints);
  const previousStart = addLocalDays(opts.rangeStart, -opts.rangeDays);
  const previousEnd = addLocalDays(opts.rangeStart, -1);
  if (opts.availableFromDate && previousStart < opts.availableFromDate) {
    return { dailyRows, hourlyRows: [], metricTrends: NULL_TRENDS, cost: currentCost };
  }
  const previousDaily = buildDailyRowsFromMap(previousByKey, previousStart, previousEnd);
  const previousPoints: Array<UsageTrendPoint | undefined> = [];
  for (let date = previousStart; date <= previousEnd; date = addLocalDays(date, 1)) {
    previousPoints.push(previousByKey.get(date));
  }
  const previousCost = summarizeTrendCost(previousPoints);
  return {
    dailyRows,
    hourlyRows: [],
    metricTrends: compareSummaries(
      summarizeTrendRows({ dailyRows, hourlyRows: [], hourly: false }),
      summarizeTrendRows({ dailyRows: previousDaily, hourlyRows: [], hourly: false }),
      currentCost,
      previousCost,
    ),
    cost: currentCost,
  };
}
