import { addLocalDays, localDateDaysAgo, localDateNow } from './timezone.js';

export interface DashboardDateRange { start: string; end: string; fromTime?: string; toTime?: string }
export const CUSTOM_RANGE_LOOKBACK_DAYS = 365;

export function rollingDayRange(now = new Date()): DashboardDateRange {
  const from = new Date(now.getTime() - 86_400_000);
  return { start: localDateNow(undefined, from), end: localDateNow(undefined, now), fromTime: from.toISOString(), toTime: now.toISOString() };
}

export function previousRollingRange(range: DashboardDateRange): DashboardDateRange {
  const end = new Date(range.fromTime!);
  return rollingDayRange(end);
}

export function appendDashboardRangeQuery(query: URLSearchParams, range?: DashboardDateRange | null): void {
  if (range?.fromTime && range.toTime) {
    query.set('fromTime', range.fromTime); query.set('toTime', range.toTime);
  } else if (range) {
    query.set('fromDate', range.start); query.set('toDate', range.end);
  }
}

export function dateRangeDays(range: DashboardDateRange): number {
  return Math.round((Date.parse(`${range.end}T00:00:00Z`) - Date.parse(`${range.start}T00:00:00Z`)) / 86_400_000) + 1;
}

export function dateRangeLookback(range: DashboardDateRange, now = new Date()): number {
  return dateRangeDays({ start: range.start, end: localDateNow(undefined, now) });
}

export function isDashboardDateRange(value: unknown, now = new Date()): value is DashboardDateRange {
  if (!value || typeof value !== 'object') return false;
  // Instant windows are transient and must not become a saved custom date range.
  if ('fromTime' in value || 'toTime' in value) return false;
  const { start, end } = value as DashboardDateRange;
  const valid = (date: unknown): date is string => {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    const stamp = Date.parse(`${date}T00:00:00Z`);
    return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === date;
  };
  return valid(start) && valid(end) && start <= end && end <= localDateNow(undefined, now)
    && start >= localDateDaysAgo(CUSTOM_RANGE_LOOKBACK_DAYS, undefined, now);
}

export function formatDashboardDateRange(range: DashboardDateRange): string {
  return range.start === range.end ? range.start : `${range.start} – ${range.end}`;
}

/** A moving 24-hour view can display its previous reading while fetching new bounds. */
export function dashboardRangeCacheKey(days: number, range?: DashboardDateRange | null, now = new Date()): string {
  const scope = dashboardRangeScopeKey(days, range);
  return range ? scope : `${localDateNow(undefined, now)}|${scope}`;
}

/** Exact bounds identify requests; a display scope survives background clock advances. */
export function dashboardRangeKey(days: number, range?: DashboardDateRange | null): string {
  return range?.fromTime ? `rolling:${range.fromTime}:${range.toTime}` : range ? `${range.start}:${range.end}` : `last:${days}`;
}

export function dashboardRangeScopeKey(days: number, range?: DashboardDateRange | null): string {
  const rollingDay = range?.fromTime && range.toTime && Date.parse(range.toTime) - Date.parse(range.fromTime) === 86_400_000;
  return rollingDay ? 'rolling:24h' : dashboardRangeKey(days, range);
}

export const HEATMAP_LOOKBACK_DAYS = 365;

function calendarDate(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value).trim());
  return match?.[1] ?? '';
}

/** Shanghai-calendar span from the day before `date` through today. */
export function hourlyDaysForSelectedDate(
  selectedDate: string | null | undefined,
  now = new Date(),
): number {
  const date = calendarDate(selectedDate ?? '');
  if (!date) return 1;
  const today = localDateNow(undefined, now);
  const start = Date.parse(`${date}T00:00:00.000Z`);
  const end = Date.parse(`${today}T00:00:00.000Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 1;
  return Math.max(2, Math.round((end - start) / 86_400_000) + 2);
}

/** Daily lookback for heatmap vs model/tool breakdown / hourly for the selected range. */
export function resolveDashboardFetchDays(
  rangeDays: number,
  selectedDate?: string | null,
  now = new Date(),
  dateRange?: DashboardDateRange | null,
): {
  dailyDays: number;
  breakdownDays: number;
  /**
   * Hourly follows the selected range. Heatmap drill-down expands just enough
   * to include that calendar day and its comparison day.
   */
  hourlyDays: number;
  dailyRange?: DashboardDateRange;
  hourlyRange?: DashboardDateRange;
  breakdownRange?: DashboardDateRange;
} {
  if (dateRange) {
    const lookback = dateRangeLookback(dateRange, now);
    const previousStart = addLocalDays(dateRange.start, -dateRangeDays(dateRange));
    const heatmapStart = addLocalDays(localDateNow(undefined, now), -(HEATMAP_LOOKBACK_DAYS - 1));
    const hourlyStart = selectedDate && selectedDate < dateRange.start
      ? addLocalDays(selectedDate, -1) : addLocalDays(dateRange.start, -1);
    return {
      dailyDays: Math.max(lookback + rangeDays, HEATMAP_LOOKBACK_DAYS),
      breakdownDays: rangeDays,
      hourlyDays: Math.max(lookback + 1, hourlyDaysForSelectedDate(selectedDate, now)),
      dailyRange: { start: previousStart < heatmapStart ? previousStart : heatmapStart, end: localDateNow(undefined, now) },
      hourlyRange: { start: hourlyStart, end: localDateNow(undefined, now) },
      breakdownRange: dateRange,
    };
  }
  return {
    dailyDays: Math.max(rangeDays, HEATMAP_LOOKBACK_DAYS),
    breakdownDays: rangeDays,
    hourlyDays: Math.max(
      rangeDays === 1 ? 2 : rangeDays,
      hourlyDaysForSelectedDate(selectedDate, now),
    ),
  };
}
