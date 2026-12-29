import type { TaskFilter } from 'quotern-core';
import { appendDashboardRangeQuery } from 'quotern-core/dashboard-range';
import type { InsightRange } from './insight-range.ts';
import { createPerformanceSearch, parsePerformanceSearch } from './performance-page.ts';
import type { SessionScope } from './session-page.ts';

export interface TaskSearch extends TaskFilter, InsightRange {
  source: string;
  open?: string;
}

export function parseTaskSearch(raw: Record<string, unknown>): TaskSearch {
  const { days, range, period, source, project } = parsePerformanceSearch(raw);
  const page = Number(raw.page);
  return { days, range, period, source, project, q: typeof raw.q === 'string' ? raw.q.slice(0, 256) : '',
    sort: ['cost', 'tokens', 'duration'].includes(String(raw.sort)) ? raw.sort as TaskFilter['sort'] : 'recent',
    page: Number.isSafeInteger(page) && page > 0 && page < 1e9 ? page : 1,
    ...(typeof raw.open === 'string' && raw.open.length <= 128 ? { open: raw.open } : {}) };
}

export function createTaskSearch(scope?: SessionScope) {
  return parseTaskSearch({ ...createPerformanceSearch(scope) });
}

export function taskQuery(search: TaskSearch) {
  const params = new URLSearchParams({ days: String(search.days), page: String(search.page), sort: search.sort });
  appendDashboardRangeQuery(params, search.period);
  if (search.source) params.set('sources', search.source);
  if (search.project) params.set('project', search.project);
  if (search.q) params.set('q', search.q);
  return '/functions/tud-tasks?' + params;
}
