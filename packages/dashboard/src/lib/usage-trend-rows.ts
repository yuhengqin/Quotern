import { addLocalDays, localDateAndHour } from 'quotern-core/timezone';
import type { UsageTrend, UsageTrendPoint } from 'quotern-core';
import type { DashboardDateRange } from './dashboard-date-range.ts';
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

export interface SourceFilteredTrendData {
  dailyRows: DashboardDailyUsageRow[];
  hourlyRows: DashboardHourlyUsageRow[];
  metricTrends: DashboardMetricTrends;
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
    durationMinutes: 0,
  };
}

function trendPointToHourlyRow(
  date: string,
  hour: number,
  point: UsageTrendPoint | undefined,
  hourLabel = DASHBOARD_HOURS[hour] ?? String(hour).padStart(2, '0'),
): DashboardHourlyUsageRow {
  return {
    day: weekdayForDate(date),
    hour,
    hourLabel,
    inputTokens: point?.inputTokens ?? 0,
    cachedInputTokens: point?.cacheReadTokens ?? 0,
    outputTokens: point?.outputTokens ?? 0,
    totalTokens: point?.tokens ?? 0,
    costUsd: point?.knownCostUsd ?? 0,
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
): DashboardMetricTrends {
  return {
    inputTokens: metricTrend(current.inputTokens, previous.inputTokens),
    outputTokens: metricTrend(current.outputTokens, previous.outputTokens),
    totalTokens: metricTrend(current.totalTokens, previous.totalTokens),
    totalCostUsd: metricTrend(current.totalCostUsd, previous.totalCostUsd),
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
    const hideComparison =
      (opts.availableFromTime && Date.parse(opts.availableFromTime) > Date.parse(opts.previousRollingRange.fromTime)) ||
      (opts.availableFromDate && opts.previousRollingRange.start < opts.availableFromDate);
    if (hideComparison) {
      return { dailyRows, hourlyRows, metricTrends: NULL_TRENDS };
    }
    const previousHourly = buildRollingRows(previousByKey, opts.previousRollingRange);
    return {
      dailyRows,
      hourlyRows,
      metricTrends: compareSummaries(
        summarizeTrendRows({ dailyRows: [], hourlyRows, hourly: true }),
        summarizeTrendRows({ dailyRows: [], hourlyRows: previousHourly, hourly: true }),
      ),
    };
  }

  if (opts.hourly) {
    const currentDate = opts.rangeEnd;
    const previousDate = addLocalDays(currentDate, -1);
    const maxHour = Math.min(Math.max(opts.upToHour, 0), 23);
    const hourlyRows = Array.from({ length: maxHour + 1 }, (_, hour) =>
      trendPointToHourlyRow(currentDate, hour, currentByKey.get(`${currentDate}T${String(hour).padStart(2, '0')}`)),
    );
    const dailyRows = buildDailyRowsFromMap(currentByKey, currentDate, currentDate);
    if (opts.availableFromDate && previousDate < opts.availableFromDate) {
      return { dailyRows, hourlyRows, metricTrends: NULL_TRENDS };
    }
    const previousHourly = Array.from({ length: maxHour + 1 }, (_, hour) =>
      trendPointToHourlyRow(previousDate, hour, previousByKey.get(`${previousDate}T${String(hour).padStart(2, '0')}`)),
    );
    return {
      dailyRows,
      hourlyRows,
      metricTrends: compareSummaries(
        summarizeTrendRows({ dailyRows: [], hourlyRows, hourly: true }),
        summarizeTrendRows({ dailyRows: [], hourlyRows: previousHourly, hourly: true }),
      ),
    };
  }

  const dailyRows = buildDailyRowsFromMap(currentByKey, opts.rangeStart, opts.rangeEnd);
  const previousStart = addLocalDays(opts.rangeStart, -opts.rangeDays);
  const previousEnd = addLocalDays(opts.rangeStart, -1);
  if (opts.availableFromDate && previousStart < opts.availableFromDate) {
    return { dailyRows, hourlyRows: [], metricTrends: NULL_TRENDS };
  }
  const previousDaily = buildDailyRowsFromMap(previousByKey, previousStart, previousEnd);
  return {
    dailyRows,
    hourlyRows: [],
    metricTrends: compareSummaries(
      summarizeTrendRows({ dailyRows, hourlyRows: [], hourly: false }),
      summarizeTrendRows({ dailyRows: previousDaily, hourlyRows: [], hourly: false }),
    ),
  };
}
