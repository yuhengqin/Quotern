import { selectFilterTime, type FilterTime } from './page-filters.ts';
import { dashboardNow } from './demo-runtime.ts';
import type { SessionActivitySnapshot } from 'quotern-core';
import { dateRangeDays, type DashboardDateRange } from 'quotern-core/dashboard-range';
import { isCalendarDate } from 'quotern-core/timezone';
import { calendarPreset, DASHBOARD_RANGE_DAYS, isDashboardRange, type DashboardRange } from './dashboard-range.ts';
import { localDateDaysAgo, localDateNow } from './stats-timezone.ts';
import { relatedSessionActivity, type SessionSort, type SessionSortDirection } from './session-activity.ts';
import { parseTaskSearch, type TaskSearch } from './task-page.ts';
import { parsePerformanceSearch, type PerformanceSearch } from './performance-page.ts';

export interface SessionScope {
  preset?: DashboardRange;
  days: number;
  selectedDate: string | null;
  dateRange: DashboardDateRange | null;
  sources: readonly string[];
}

export interface SessionPageSearch {
  days: number;
  /** Absent for an inherited frozen window; presets use the live dashboard semantics. */
  range?: DashboardRange | 'custom';
  previousRange?: DashboardRange;
  start?: string;
  end?: string;
  fromTime?: string;
  toTime?: string;
  scopeSources: string[];
  group?: string;
  q: string;
  sources: string[];
  project: string;
  model?: string;
  groupBy?: 'none' | 'date' | 'project';
  sort: SessionSort;
  direction: SessionSortDirection;
  page: number;
  pageSize: number;
  sessionSource?: string;
  sessionId?: string;
  sessionFocus?: string;
  sessionPeriod?: 'selected';
  subscriptionReturn?: boolean;
  taskReturn?: TaskSearch;
  performanceReturn?: PerformanceSearch;
}

const strings = (value: unknown): string[] => Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === 'string' && Boolean(item)))] : [];

/** Validate direct links and browser history, including JSON-encoded multi-selects. */
export function parseSessionPageSearch(raw: Record<string, unknown>, { firstPageOnly = false }: { firstPageOnly?: boolean } = {}): SessionPageSearch {
  const days = Number(raw.days), page = Number(raw.page);
  const preset = isDashboardRange(raw.range) ? raw.range : undefined;
  const calendar = !preset && isCalendarDate(raw.start) && isCalendarDate(raw.end) && raw.start <= raw.end;
  const instants = calendar && typeof raw.fromTime === 'string' && typeof raw.toTime === 'string'
    && Number.isFinite(Date.parse(raw.fromTime)) && Number.isFinite(Date.parse(raw.toTime)) && Date.parse(raw.fromTime) < Date.parse(raw.toTime);
  const target = ['codex', 'claude', 'dsh', 'antigravity', 'muse'].includes(String(raw.sessionSource)) && typeof raw.sessionId === 'string' && raw.sessionId.length > 0 && raw.sessionId.length <= 512 && !/[\u0000-\u001f]/.test(raw.sessionId);
  return {
    days: preset ? DASHBOARD_RANGE_DAYS[preset] : Number.isInteger(days) && days >= 1 && days <= 365 ? days : 7,
    ...(preset ? { range: preset } : raw.range === 'custom' && calendar ? { range: 'custom' as const } : {}),
    ...(calendar && isDashboardRange(raw.previousRange) ? { previousRange: raw.previousRange } : {}),
    ...(calendar ? { start: raw.start as string, end: raw.end as string } : {}),
    ...(instants ? { fromTime: raw.fromTime as string, toTime: raw.toTime as string } : {}),
    scopeSources: strings(raw.scopeSources),
    ...(typeof raw.group === 'string' && raw.group ? { group: raw.group } : {}),
    q: typeof raw.q === 'string' ? raw.q : '',
    sources: strings(raw.sources),
    project: typeof raw.project === 'string' ? raw.project : '',
    ...(typeof raw.model === 'string' && raw.model ? { model: raw.model } : {}),
    ...(['date','project'].includes(String(raw.groupBy)) ? {groupBy: raw.groupBy as 'date'|'project'} : {}),
    sort: ['recent', 'tokens', 'cost', 'duration'].includes(String(raw.sort)) ? raw.sort as SessionSort : 'recent',
    direction: raw.direction === 'ascending' ? 'ascending' : 'descending',
    page: !firstPageOnly && Number.isSafeInteger(page) && page > 0 ? page : 1,
    pageSize: !firstPageOnly && [12, 24, 48].includes(Number(raw.pageSize)) ? Number(raw.pageSize) : 12,
    ...(target ? { sessionSource: String(raw.sessionSource), sessionId: raw.sessionId as string, ...(typeof raw.sessionFocus === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(raw.sessionFocus) ? { sessionFocus: raw.sessionFocus } : {}), ...(raw.sessionPeriod === 'selected' && calendar ? { sessionPeriod: 'selected' as const } : {}) } : {}),
    ...(raw.subscriptionReturn === true ? { subscriptionReturn: true } : {}),
    ...(raw.taskReturn && typeof raw.taskReturn === 'object' && !Array.isArray(raw.taskReturn) ? { taskReturn: parseTaskSearch(raw.taskReturn as Record<string, unknown>) } : {}),
    ...(raw.performanceReturn && typeof raw.performanceReturn === 'object' && !Array.isArray(raw.performanceReturn) ? { performanceReturn: parsePerformanceSearch(raw.performanceReturn as Record<string, unknown>) } : {}),
  };
}

export function createSessionDetailSearch(target: { source: string; sessionId: string }, range?: SessionActivitySnapshot['range']): SessionPageSearch {
  return parseSessionPageSearch({
    sessionSource: target.source, sessionId: target.sessionId,
    ...(range ? { start: range.fromDate, end: range.toDate, fromTime: range.fromTime, toTime: range.toTime, sessionPeriod: 'selected' } : {}),
  });
}

/** Freeze the overview's range so navigation cannot silently move its denominator. */
export function createSessionPageSearch(scope: SessionScope, now = dashboardNow()): SessionPageSearch {
  const range = scope.selectedDate ? { start: scope.selectedDate, end: scope.selectedDate } : scope.dateRange;
  return parseSessionPageSearch({
    days: scope.selectedDate ? 1 : scope.days,
    start: range?.start ?? localDateDaysAgo(scope.days, undefined, now),
    end: range?.end ?? localDateNow(undefined, now),
    ...range,
    ...(scope.preset && range && !range.fromTime ? { range: 'custom', previousRange: scope.preset } : {}),
    scopeSources: [...scope.sources],
  });
}

export function updateSessionPageSearch(search: SessionPageSearch, patch: Partial<SessionPageSearch>): SessionPageSearch {
  return parseSessionPageSearch({ ...search, page: 1, ...patch });
}

export function sessionTimePatch({ value, customRange }: FilterTime): Partial<SessionPageSearch> {
  return {
    start: customRange?.start, end: customRange?.end, fromTime: undefined, toTime: undefined,
    previousRange: customRange ? value : undefined,
    range: customRange ? 'custom' : value,
    days: customRange ? dateRangeDays(customRange) : DASHBOARD_RANGE_DAYS[value],
  };
}

export function selectSessionPageRange(search: SessionPageSearch, range: DashboardRange | DashboardDateRange): SessionPageSearch {
  return updateSessionPageSearch(search, sessionTimePatch(selectFilterTime(sessionTimeRangeControl(search), range)));
}

/** Preserve inherited exact bounds, while reflecting their matching preset if possible. */
export function sessionTimeRangeControl(search: SessionPageSearch, now = dashboardNow()): { value: DashboardRange; customRange: DashboardDateRange | null } {
  if (search.range && search.range !== 'custom') return { value: search.range, customRange: null };
  if (search.fromTime && search.toTime) return { value: 'last-24-hours', customRange: null };
  const calendar = search.start && search.end ? { start: search.start, end: search.end } : null;
  const preset = calendarPreset(search.days);
  if (search.range !== 'custom' && preset && (!calendar || calendar.start === localDateDaysAgo(search.days, undefined, now) && calendar.end === localDateNow(undefined, now))) {
    return { value: preset, customRange: null };
  }
  return { value: search.previousRange ?? preset ?? 'last-7-days', customRange: calendar ?? { start: localDateDaysAgo(search.days, undefined, now), end: localDateNow(undefined, now) } };
}

export const sessionAttributionKey = (row: Pick<SessionActivitySnapshot['billing'][number], 'service' | 'mode' | 'accountRef'>): string => JSON.stringify([row.service, row.mode, row.accountRef]);

export function sessionPageRows(snapshot: SessionActivitySnapshot, group?: string) {
  if (!group) return snapshot.sessions;
  const attribution = snapshot.billing.find(row => sessionAttributionKey(row) === group);
  return attribution ? relatedSessionActivity(snapshot.sessions, attribution) : [];
}
