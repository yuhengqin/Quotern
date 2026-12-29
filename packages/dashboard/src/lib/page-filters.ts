import type { DashboardDateRange } from 'quotern-core/dashboard-range';
import type { DashboardRange } from './dashboard-range.ts';

export interface FilterTime {
  value: DashboardRange;
  customRange: DashboardDateRange | null;
}

export interface PageFilters {
  time: FilterTime;
  sources: string[];
  q?: string;
  project?: string;
  model?: string;
}

export type FilterPatch = Partial<PageFilters>;

/** A calendar selection overlays the last shortcut, even when both span the same number of days. */
export function selectFilterTime(current: FilterTime, next: DashboardRange | DashboardDateRange): FilterTime {
  return typeof next === 'string' ? { value: next, customRange: null } : { ...current, customRange: next };
}

/** Clearing the toolbar keeps dates, sorting, grouping and any drill-down scope. */
export function clearPageFilters(value: PageFilters): FilterPatch {
  return {
    sources: [],
    ...('q' in value ? { q: '' } : {}),
    ...('project' in value ? { project: '' } : {}),
    ...('model' in value ? { model: '' } : {}),
  };
}

export function agentSelection(keys: string[], previous: string[], available: string[]): string[] {
  if (keys.includes('all') && previous.length) return [];
  return keys.filter(key => key !== 'all' && available.includes(key));
}
