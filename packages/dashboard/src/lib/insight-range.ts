import { dateRangeDays, type DashboardDateRange } from 'quotern-core/dashboard-range';
import type { FilterPatch } from './page-filters.ts';
import { isCalendarDate } from 'quotern-core/timezone';
import { calendarPreset, DASHBOARD_RANGE_DAYS, type DashboardRange } from './dashboard-range.ts';

export interface InsightRange {
  days: number;
  // Only an explicit 1D selection moves. Inherited bounds stay fixed on return.
  range?: 'last-24-hours';
  period?: DashboardDateRange;
}

export function parseInsightRange(raw: Record<string, unknown>): InsightRange {
  const range = raw.period as Partial<DashboardDateRange> | undefined;
  let period: DashboardDateRange | undefined;
  if (range && isCalendarDate(range.start) && isCalendarDate(range.end) && range.start <= range.end) {
    const { start, end, fromTime, toTime } = range;
    if (fromTime === undefined && toTime === undefined) period = { start, end };
    else if (typeof fromTime === 'string' && typeof toTime === 'string' && Date.parse(fromTime) < Date.parse(toTime)) {
      period = { start, end, fromTime, toTime };
    }
  }
  const rolling = raw.range === 'last-24-hours';
  return {
    days: rolling ? 1 : DASHBOARD_RANGE_DAYS[calendarPreset(Number(raw.days)) ?? 'last-7-days'],
    ...(rolling ? { range: 'last-24-hours' } : {}),
    ...(period && dateRangeDays(period) <= 365 ? { period } : {}),
  };
}

export function insightRangeControl({ days, range, period }: InsightRange) {
  const value: DashboardRange = period?.fromTime ? 'last-24-hours' : range ?? calendarPreset(days) ?? 'last-7-days';
  return { value, customRange: period && !period.fromTime ? period : null };
}

export function selectInsightRange(value: DashboardRange): InsightRange {
  return { days: DASHBOARD_RANGE_DAYS[value], range: value === 'last-24-hours' ? value : undefined, period: undefined };
}

export function insightFilterPatch({ time, sources, ...fields }: FilterPatch) {
  return {
    ...fields,
    ...(sources ? { source: sources.join(',') } : {}),
    ...(time ? { ...selectInsightRange(time.value), period: time.customRange ?? undefined } : {}),
  };
}

// Keep the previous reading during clock ticks, without sharing it with “today”.
export function insightQuery<T extends InsightRange>(search: T, rolling: DashboardDateRange | null, build: (search: T) => string) {
  const key = build(search);
  if (!rolling || search.period) return { key, query: key };
  return { key: 'rolling:' + key, query: build({ ...search, period: rolling }) };
}
