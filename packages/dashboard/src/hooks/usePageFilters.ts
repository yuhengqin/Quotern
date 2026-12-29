import type { DashboardDateRange } from 'quotern-core/dashboard-range';
import type { DashboardRange } from '../lib/dashboard-range';
import { clearPageFilters, selectFilterTime, type FilterPatch, type PageFilters } from '../lib/page-filters';
import { useFilterSearch } from '../components/FilterSearch';

/** The host persists patches in its URL or overview preferences. Draft edits stay local. */
export function usePageFilters(value: PageFilters, apply: (patch: FilterPatch) => void) {
  const search = useFilterSearch(value.q ?? '', q => apply({ q }));
  const selectTime = (next: DashboardRange | DashboardDateRange) => {
    apply({ time: selectFilterTime(value.time, next) });
  };
  const clear = () => {
    search.resetSearch();
    apply(clearPageFilters(value));
  };
  return { value, search, selectTime, apply, clear };
}

export type PageFilterController = ReturnType<typeof usePageFilters>;
