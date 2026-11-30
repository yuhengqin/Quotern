import type { DashboardData } from '../lib/dashboard-model.ts';
import { dashboardNow } from '../lib/demo-runtime.ts';
import { useEffect, useRef, useState } from 'react';
import { ensureLocalRange, fetchUsageDataset, isCliBackend } from '@/lib/api';
import { buildDashboardDataFromDataset } from '@/lib/dashboard-data';
import { resolveDashboardFetchDays } from 'quotern-core/dashboard-range';
import { buildShareDataFromDataset } from '../lib/share-snapshot';
import type { ShareSnapshot } from './ShareSnapshotContext';
import { dateRangeLookback } from '@/lib/dashboard-date-range';
import { dashboardRangeKey, type DashboardDateRange } from 'quotern-core/dashboard-range';

/** Fetch only for the share session; no dashboard state writes or extra polling. */
export function useShareData(initial: ShareSnapshot | null, rangeDays: number, selectedDate: string | null, dateRange?: DashboardDateRange | null) {
  const key = `${dashboardRangeKey(rangeDays, dateRange)}:${selectedDate ?? ''}`;
  const collectDays = dateRange ? Math.min(365, dateRangeLookback(dateRange) + rangeDays) : rangeDays;
  const cache = useRef(new Map<string, DashboardData>());
  const ensuredDays = useRef(initial && !initial.loading && !initial.error ? initial.filters.dateRange ? dateRangeLookback(initial.filters.dateRange) : initial.filters.rangeDays : 0);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState(() => {
    // A newly selected heatmap day may still need expanded hourly history.
    if (initial && !initial.loading && !initial.error && !initial.filters.selectedDate) {
      cache.current.set(`${dashboardRangeKey(initial.filters.rangeDays, initial.filters.dateRange)}:${initial.filters.selectedDate ?? ''}`, initial.data);
    }
    return { key, data: cache.current.get(key) ?? null, loading: !cache.current.has(key), error: null as string | null };
  });

  useEffect(() => {
    let cancelled = false;
    const cached = cache.current.get(key);
    if (cached) {
      setState({ key, data: cached, loading: false, error: null });
      return;
    }
    setState({ key, data: null, loading: true, error: null });
    void (async () => {
      try {
        if (isCliBackend() && collectDays > ensuredDays.current) {
          await ensureLocalRange(collectDays, Boolean(dateRange));
          if (cancelled) return;
          ensuredDays.current = Math.max(ensuredDays.current, collectDays);
        }
        const dataset = await fetchUsageDataset(resolveDashboardFetchDays(rangeDays, selectedDate, dashboardNow(), dateRange));
        if (cancelled) return;
        const data = buildShareDataFromDataset(dataset, rangeDays, buildDashboardDataFromDataset, dateRange);
        cache.current.set(key, data);
        setState({ key, data, loading: false, error: null });
      } catch (error) {
        if (cancelled) return;
        setState({ key, data: null, loading: false, error: error instanceof Error ? error.message : '数据加载失败' });
      }
    })();
    return () => { cancelled = true; };
  }, [key, rangeDays, selectedDate, dateRange, collectDays, revision]);

  // A new selection must never expose the previous request's data, even before effects run.
  const cached = cache.current.get(key);
  const matches = state.key === key;
  return {
    data: cached ?? (matches ? state.data : null),
    loading: !cached && (!matches || state.loading),
    error: matches ? state.error : null,
    retry: () => setRevision((current) => current + 1),
  };
}
