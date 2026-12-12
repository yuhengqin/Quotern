import { startTransition, useCallback, useEffect, useRef, useState } from 'react';
import {
  dashboardRangeCacheKey, dashboardRangeKey, dateRangeLookback, resolveDashboardFetchDays, type DashboardDateRange,
} from 'quotern-core/dashboard-range';
import { rememberRangeValue } from 'quotern-core/range-query-cache';
import type { UsageDataset, UsageDatasetFetchDays } from './usage-dataset.ts';

interface DashboardHost<T> {
  emptyDashboardData: T;
  now(): Date;
  readOnly?(): boolean;
  sample?(): T | undefined;
  ensureLocalRange(days: number, custom: boolean): Promise<unknown>;
  fetchUsageDataset(days: UsageDatasetFetchDays): Promise<UsageDataset>;
  probe?(): Promise<{ lastSyncAt: string | null }>;
  buildDashboardDataFromDataset(dataset: UsageDataset, days: number, range?: DashboardDateRange | null): T;
  stabilizeDashboardData(previous: T, next: T): T;
  subscribeAutomaticRefresh(poll: () => void, options: { readOnly: boolean; onFocus: () => void }): () => void;
}

export type DashboardDataSource = 'api' | 'sample';

interface DashboardDataState<T> {
  data: T;
  source: DashboardDataSource;
  loading: boolean;
  refreshing: boolean;
  /** Local ensure+resync for an expanded today/7D/30D/90D window. */
  syncingRange: boolean;
  error: string | null;
}

interface RangeCacheEntry<T> {
  data: T;
  source: DashboardDataSource;
  error: string | null;
}

/** Both hosts share cancellation, range caching, backfill and refresh ordering. */
export function useDashboardView<T extends object>(
  host: DashboardHost<T>,
  rangeDays: number,
  selectedDate?: string | null,
  dateRange?: DashboardDateRange | null,
  options: { enabled?: boolean } = {},
) {
  const { emptyDashboardData, ensureLocalRange, fetchUsageDataset, buildDashboardDataFromDataset,
    stabilizeDashboardData, subscribeAutomaticRefresh } = host;
  const enabled = options.enabled ?? true;
  const rangeKey = dashboardRangeKey(rangeDays, dateRange);
  const cacheKey = dashboardRangeCacheKey(rangeDays, dateRange, host.now());
  const scopeKey = `${cacheKey}|${rangeKey}`;
  const collectDays = dateRange ? Math.min(365, dateRangeLookback(dateRange, host.now()) + rangeDays) : rangeDays;
  const sample = host.sample?.();
  const mockEnabled = sample !== undefined;
  const [revision, setRevision] = useState(0);
  const lastSeenSyncAtRef = useRef<string | null>(null);
  const ensuredMaxDaysRef = useRef(0);
  const lastFetchedRangeKeyRef = useRef<string | null>(null);
  const lastRequestedScopeRef = useRef<string | null>(null);
  const lastRevisionRef = useRef<number | null>(null);
  const cachedHourlyDaysRef = useRef(0);
  const rangeFetchInFlightRef = useRef(false);
  const completedViewRef = useRef<{ scopeKey: string; rangeKey: string; state: DashboardDataState<T> } | null>(null);
  const rangeCacheRef = useRef(new Map<string, RangeCacheEntry<T>>());
  const dataRef = useRef<T>(
    mockEnabled ? sample : emptyDashboardData,
  );
  const [state, setState] = useState<DashboardDataState<T>>(() => ({
    data: mockEnabled
      ? sample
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
    const fetchDays = resolveDashboardFetchDays(rangeDays, selectedDate, host.now(), dateRange);

    const needsEnsure = collectDays > ensuredMaxDaysRef.current;
    const isEmpty = (data: T) => data === emptyDashboardData;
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

    const applyResult = (next: DashboardDataState<T>) => {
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
        lastSeenSyncAtRef.current = dataset.syncStatus?.lastSyncAt ?? null;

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
            data: sample,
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
            data: sample,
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
  }, [enabled, rangeKey, cacheKey, scopeKey, rangeDays, selectedDate, dateRange, collectDays, revision, mockEnabled, host]);

  useEffect(() => {
    if (!enabled) return;
    let probing = false;
    let disposed = false;
    const refresh = () => {
      if (!disposed && document.visibilityState === 'visible' && !rangeFetchInFlightRef.current) reload();
    };
    const poll = () => {
      if (document.visibilityState === 'hidden' || rangeFetchInFlightRef.current || probing) return;
      if (!host.probe) return refresh();
      probing = true;
      void host.probe().then(status => {
        if (status.lastSyncAt == null || status.lastSyncAt !== lastSeenSyncAtRef.current) refresh();
      }, refresh).finally(() => { probing = false; });
    };
    const unsubscribe = subscribeAutomaticRefresh(poll, { readOnly: host.readOnly?.() ?? false, onFocus: refresh });
    return () => { disposed = true; unsubscribe(); };
  }, [enabled, reload, host]);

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
