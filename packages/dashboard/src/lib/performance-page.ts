import type { PerformanceGroup, PerformanceReport } from 'quotern-core';

import { appendDashboardRangeQuery, dateRangeDays, type DashboardDateRange } from 'quotern-core/dashboard-range';
import { isCalendarDate } from 'quotern-core/timezone';
import type { SessionScope } from './session-page.ts';

export type PerformanceSort = 'label' | 'ttftP50Ms' | 'ttftP95Ms' | 'tokensPerSecond';
export interface PerformanceSearch { days: number; period?: DashboardDateRange; sample?: string; source: string; model: string; project: string; groupBy: PerformanceGroup; sort: PerformanceSort; direction: 'ascending' | 'descending'; compare: string[] }
export function parsePerformanceSearch(raw: Record<string, unknown>): PerformanceSearch {
  const text = (key: string) => typeof raw[key] === 'string' ? (raw[key] as string).slice(0, 1024) : '';
  const range = raw.period as Partial<DashboardDateRange> | undefined;
  let period: DashboardDateRange | undefined;
  if (range && isCalendarDate(range.start) && isCalendarDate(range.end) && range.start <= range.end) {
    const { start, end, fromTime, toTime } = range;
    if (fromTime === undefined && toTime === undefined) period = { start, end };
    else if (typeof fromTime === 'string' && typeof toTime === 'string' && Date.parse(fromTime) < Date.parse(toTime)) {
      period = { start, end, fromTime, toTime };
    }
  }
  return { ...(period && dateRangeDays(period) <= 365 ? { period } : {}), ...(text('sample') ? { sample: text('sample') } : {}),
    days: [1, 7, 30, 90].includes(Number(raw.days)) ? Number(raw.days) : 7,
    source: text('source'), model: text('model'), project: text('project'),
    groupBy: ['source', 'model', 'project'].includes(String(raw.groupBy)) ? raw.groupBy as PerformanceGroup : 'model',
    sort: ['label', 'ttftP50Ms', 'ttftP95Ms', 'tokensPerSecond'].includes(String(raw.sort)) ? raw.sort as PerformanceSort : 'label',
    direction: raw.direction === 'descending' ? 'descending' : 'ascending',
    compare: Array.isArray(raw.compare) ? [...new Set(raw.compare.filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 1024))].slice(0, 4) : [] };
}

export function createPerformanceSearch(scope?: SessionScope) {
  const period = scope?.selectedDate ? { start: scope.selectedDate, end: scope.selectedDate } : scope?.dateRange;
  return parsePerformanceSearch({ days: scope?.days, period, source: scope?.sources.join(',') });
}

// Drill down against all matching observations, before the service caps the latest sample list.
export function performanceQuery(search: PerformanceSearch, samplesOnly = false) {
  const filters = samplesOnly && search.sample ? { ...search, [search.groupBy]: search.sample } : search;
  const params = new URLSearchParams({ days: String(search.days), groupBy: search.groupBy });
  appendDashboardRangeQuery(params, search.period);
  if (filters.source) params.set('sources', filters.source);
  if (filters.model) params.set('model', filters.model);
  if (filters.project) params.set('project', filters.project);
  if (!samplesOnly && search.compare.length) params.set('compareModels', JSON.stringify(search.compare));
  return '/functions/tud-performance?' + params;
}

export function sortPerformanceGroups(rows: PerformanceReport['groups'], sort: PerformanceSort, direction: PerformanceSearch['direction']) {
  return [...rows].sort((a, b) => {
    const first = a[sort], second = b[sort];
    if (first === null || second === null) return first === second ? a.label.localeCompare(b.label) : first === null ? 1 : -1;
    const order = typeof first === 'string' ? first.localeCompare(String(second)) : first - Number(second);
    return (direction === 'descending' ? -order : order) || a.label.localeCompare(b.label);
  });
}

/** Old runtimes reject unknown query parameters; retain their usable base report. */
export async function loadPerformanceReport(query: string, load: (url: string) => Promise<PerformanceReport>): Promise<PerformanceReport & { comparisonUnsupported?: boolean }> {
  try { return await load(query); }
  catch (error) {
    const [path, search] = query.split('?'), params = new URLSearchParams(search);
    if (!params.has('compareModels') || !(error instanceof Error) || error.message !== 'INVALID_PERFORMANCE_QUERY') throw error;
    params.delete('compareModels');
    return { ...await load(`${path}?${params}`), comparisonUnsupported: true };
  }
}
