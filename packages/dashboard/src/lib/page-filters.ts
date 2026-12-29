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

export type CountedFilterValue = { value: string; count: number };
export type ProjectFilterData =
  | { unit: 'sessions'; values: readonly CountedFilterValue[]; counts?: never }
  | { unit: 'tasks' | 'samples'; values?: readonly string[]; counts?: Readonly<Record<string, number>> };

/** Keep raw identities, including a selection that disappeared when the scope changed. */
export function projectFilterOptions(values: ProjectFilterData['values'], selected: string, totals?: ProjectFilterData['counts']) {
  const counts = new Map<string, number | undefined>();
  for (const item of values ?? []) {
    if (typeof item === 'string') {
      // Older runtimes only return project names. A missing count is not a measured zero.
      counts.set(item, totals && Object.hasOwn(totals, item) ? totals[item] : undefined);
    } else counts.set(item.value, item.count);
  }
  if (selected && !counts.has(selected)) counts.set(selected, totals ? 0 : undefined);
  return [...counts].map(([value, count]) => ({ value, count }))
    .sort((a, b) => (b.count ?? -1) - (a.count ?? -1) || a.value.localeCompare(b.value));
}

export function modelFilterOptions(values: readonly string[], selected: string) {
  const models = new Set(values);
  if (selected) models.add(selected);
  return [...models].sort();
}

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
