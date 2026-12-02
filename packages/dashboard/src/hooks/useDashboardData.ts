import type { DashboardDataWithTrends } from '../lib/dashboard-model.ts';
import { dashboardNow, isDemoMode } from '../lib/demo-runtime.ts';
import { dashboardRangeCacheKey, dateRangeLookback } from '@/lib/dashboard-date-range';
import { dashboardRangeKey, type DashboardDateRange } from 'quotern-core/dashboard-range';
import { startTransition, useCallback, useEffect, useRef, useState } from 'react';
import {
  ensureLocalRange,
  fetchUsageDataset,
  isCliBackend,
} from '@/lib/api';
import {
  buildDashboardDataFromDataset,
  withClippedTodayHourly,
} from '@/lib/dashboard-data';
import { resolveDashboardFetchDays } from '@/lib/dashboard-fetch-days';
import { dashboardMockData, emptyDashboardData } from '@/lib/dashboard-mock-data';
import { isMockDataEnabled } from '@/lib/env';
import { stabilizeDashboardData } from '../lib/stabilize-dashboard-data.ts';
import { rememberRangeValue } from 'quotern-core/range-query-cache';
import { subscribeAutomaticRefresh } from '../lib/dashboard-refresh';

export type DashboardDataSource = 'api' | 'sample';

interface DashboardDataState {
  data: DashboardDataWithTrends;
  source: DashboardDataSource;
  loading: boolean;
  refreshing: boolean;
  /** Local ensure+resync for an expanded today/7D/30D/90D window. */
  syncingRange: boolean;
  error: string | null;
}

interface RangeCacheEntry {
  data: DashboardDataWithTrends;
  source: DashboardDataSource;
  error: string | null;
}

/**
 * Load the same usage snapshot as the root page.
 *
 * Equal chart inputs retain their references after a refresh.
 */
export function useDashboardData(
  rangeDays: number,
  selectedDate?: string | null,
  dateRange?: DashboardDateRange | null,
  options: { enabled?: boolean } = {},
) {
  const enabled = options.enabled ?? true;
  const rangeKey = dashboardRangeKey(rangeDays, dateRange);
  const cacheKey = dashboardRangeCacheKey(rangeDays, dateRange);
  const scopeKey = `${cacheKey}|${rangeKey}`;
  const collectDays = dateRange ? Math.min(365, dateRangeLookback(dateRange) + rangeDays) : rangeDays;
  const mockEnabled = isMockDataEnabled();
  const cliBackend = isCliBackend();
  const [revision, setRevision] = useState(0);
  const ensuredMaxDaysRef = useRef(0);
  const lastFetchedRangeKeyRef = useRef<string | null>(null);
  const lastRequestedScopeRef = useRef<string | null>(null);
  const lastRevisionRef = useRef<number | null>(null);
  const cachedHourlyDaysRef = useRef(0);
  const rangeFetchInFlightRef = useRef(false);
  const completedViewRef = useRef<{ scopeKey: string; rangeKey: string; state: DashboardDataState } | null>(null);
  const rangeCacheRef = useRef(new Map<string, RangeCacheEntry>());
  const dataRef = useRef<DashboardDataWithTrends>(
    mockEnabled ? withClippedTodayHourly(dashboardMockData) : emptyDashboardData,
  );
  const [state, setState] = useState<DashboardDataState>(() => ({
    data: mockEnabled
      ? withClippedTodayHourly(dashboardMockData)
      : emptyDashboardData,
    source: mockEnabled ? 'sample' : 'api',
    loading: true,
    refreshing: false,
    syncingRange: false,
    error: null,
  }));

  const reload = useCallback(() => {
    setRevision((current) => current + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    // Cleanup runs before the next effect, so only the active view owns this flag.
    rangeFetchInFlightRef.current = false;
    if (!enabled) {
      setState((current) =>
        current.loading || current.refreshing || current.syncingRange
          ? { ...current, loading: false, refreshing: false, syncingRange: false }
          : current,
      );
      return () => {
        cancelled = true;
      };
    }
    const fetchDays = resolveDashboardFetchDays(rangeDays, selectedDate, dashboardNow(), dateRange);

    const needsEnsure = cliBackend && collectDays > ensuredMaxDaysRef.current;
    const isEmpty = (data: DashboardDataWithTrends) => data === emptyDashboardData;
    const isRangeDrivenRefresh =
      lastFetchedRangeKeyRef.current != null &&
      lastFetchedRangeKeyRef.current !== rangeKey;
    const revisionChanged = lastRevisionRef.current !== revision;
    lastRevisionRef.current = revision;
    const scopeChanged = lastRequestedScopeRef.current !== scopeKey;
    lastRequestedScopeRef.current = scopeKey;
    const hourlyAlreadyCovered =
      lastFetchedRangeKeyRef.current === rangeKey &&
      completedViewRef.current?.scopeKey === scopeKey &&
      cachedHourlyDaysRef.current >= fetchDays.hourlyDays &&
      !needsEnsure;
    if (!revisionChanged && hourlyAlreadyCovered) {
      // A pending revalidation may already have shown another range's cache.
      const completed = completedViewRef.current!.state;
      dataRef.current = completed.data;
      setState(completed);
      return () => {
        cancelled = true;
      };
    }
    const cachedEntry = rangeCacheRef.current.get(cacheKey);

    rangeFetchInFlightRef.current = true;

    if (cachedEntry && (isRangeDrivenRefresh || scopeChanged)) {
      dataRef.current = cachedEntry.data;
      setState({ ...cachedEntry, loading: false, refreshing: false, syncingRange: false });
    } else setState((current) => {
      if (isEmpty(current.data)) {
        return {
          ...current,
          loading: true,
          refreshing: false,
          syncingRange: false,
          error: null,
        };
      }
      if (isRangeDrivenRefresh) {
        return {
          ...current,
          loading: false,
          refreshing: true,
          syncingRange: false,
          error: null,
        };
      }
      return current;
    });

    const applyResult = (next: DashboardDataState) => {
      startTransition(() => {
        if (cancelled) return;
        if (!next.error || next.error === '当前时间范围暂无用量记录') {
          rememberRangeValue(rangeCacheRef.current, cacheKey, { data: next.data, source: next.source, error: next.error });
        }
        lastFetchedRangeKeyRef.current = rangeKey;
        rangeFetchInFlightRef.current = false;
        dataRef.current = next.data;
        completedViewRef.current = { scopeKey, rangeKey, state: next };
        setState(current => current.data === next.data && current.source === next.source && current.error === next.error
          && !current.loading && !current.refreshing && !current.syncingRange ? current : next);
      });
    };

    const run = async () => {
      try {
        if (needsEnsure) {
          await ensureLocalRange(collectDays, Boolean(dateRange));
          if (cancelled) return;
          ensuredMaxDaysRef.current = Math.max(
            ensuredMaxDaysRef.current,
            collectDays,
          );
          cachedHourlyDaysRef.current = 0;
        }

        const dataset = await fetchUsageDataset(fetchDays);
        if (cancelled) return;
        if (!dataset) throw new Error('数据加载失败');

        cachedHourlyDaysRef.current = fetchDays.hourlyDays;

        const hasUsageRows = dataset.dailyRows.length > 0;
        if (hasUsageRows) {
          const built = buildDashboardDataFromDataset(dataset, rangeDays, dateRange);
          const data = dataRef.current === emptyDashboardData
            ? built : stabilizeDashboardData(dataRef.current, built);
          applyResult({
            data,
            source: 'api',
            loading: false,
            refreshing: false,
            syncingRange: false,
            error: null,
          });
          return;
        }

        const emptyMessage = '当前时间范围暂无用量记录';
        if (mockEnabled) {
          applyResult({
            data: withClippedTodayHourly(dashboardMockData),
            source: 'sample',
            loading: false,
            refreshing: false,
            syncingRange: false,
            error: emptyMessage,
          });
          return;
        }

        applyResult({
          data: emptyDashboardData,
          source: 'api',
          loading: false,
          refreshing: false,
          syncingRange: false,
          error: emptyMessage,
        });
      } catch (error: unknown) {
        if (cancelled) return;
        rangeFetchInFlightRef.current = false;
        const message =
          error instanceof Error ? error.message : 'LOAD_FAILED';
        if (cachedEntry) {
          applyResult({ ...cachedEntry, loading: false, refreshing: false, syncingRange: false, error: message });
          return;
        }
        if (mockEnabled) {
          applyResult({
            data: withClippedTodayHourly(dashboardMockData),
            source: 'sample',
            loading: false,
            refreshing: false,
            syncingRange: false,
            error: message,
          });
          return;
        }

        applyResult({
          data: emptyDashboardData,
          source: 'api',
          loading: false,
          refreshing: false,
          syncingRange: false,
          error: message,
        });
      }
    };

    // Coalesce fast tab clicks before starting another aggregate request.
    const timer = setTimeout(() => void run(), isRangeDrivenRefresh ? 80 : 0);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      rangeFetchInFlightRef.current = false;
    };
  }, [enabled, rangeKey, cacheKey, scopeKey, rangeDays, selectedDate, dateRange, collectDays, revision, mockEnabled, cliBackend]);

  useEffect(() => {
    if (!enabled || !isCliBackend()) return;

    const poll = () => {
      if (document.visibilityState === 'hidden') return;
      if (rangeFetchInFlightRef.current) return;
      reload();
    };
    return subscribeAutomaticRefresh(poll, { readOnly: isDemoMode() });
  }, [enabled, reload]);

  const rangeChanged = enabled && lastFetchedRangeKeyRef.current !== null && lastFetchedRangeKeyRef.current !== rangeKey;
  const cachedView = rangeCacheRef.current.get(cacheKey);
  return {
    ...state,
    hasReading: Boolean(cachedView),
    ...(cachedView ? { data: cachedView.data, source: cachedView.source, error: lastRequestedScopeRef.current === scopeKey ? state.error : cachedView.error, loading: false } : {}),
    loading: enabled ? (cachedView ? false : state.loading) : false,
    refreshing: !enabled || cachedView ? false : state.refreshing || rangeChanged,
    reload,
  };
}
