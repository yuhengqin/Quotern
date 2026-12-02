import type { DashboardData } from '../../../../../packages/dashboard/src/lib/dashboard-model.ts';
import { dashboardRangeCacheKey, dashboardRangeKey, dateRangeLookback, type DashboardDateRange } from 'quotern-core/dashboard-range';
import { startTransition, useCallback, useEffect, useRef, useState } from 'react';
import {
  ensureLocalRange,
  fetchSyncStatus,
  fetchUsageDataset,
} from '@/lib/api';
import {
  buildDashboardDataFromDataset,
} from '@/lib/dashboard-data';
import { resolveDashboardFetchDays } from 'quotern-core/dashboard-range';
import { emptyDashboardData } from '@/lib/dashboard-mock-data';
import { stabilizeDashboardData } from '../../../../../packages/dashboard/src/lib/stabilize-dashboard-data';
import { rememberRangeValue } from 'quotern-core/range-query-cache';
import { subscribeAutomaticRefresh } from '../../../../../packages/dashboard/src/lib/dashboard-refresh';

export type DashboardDataSource = 'api';

interface DashboardDataState {
  data: DashboardData;
  source: DashboardDataSource;
  loading: boolean;
  refreshing: boolean;
  /** Local ensure+resync for an expanded today/7D/30D/90D window. */
  syncingRange: boolean;
  error: string | null;
}

/** Last successful view per range so tab switches render instantly. */
interface RangeCacheEntry {
  data: DashboardData;
  error: string | null;
}

/**
 * Load the same usage snapshot as the root page.
 *
 * Desktop reads via IPC → in-process local-api (same ~/.quotern as CLI).
 * Empty or failed responses remain empty so the UI never substitutes sample data.
 *
 * CPU-friendly refresh strategy:
 * - Tab switches to an already-visited range show the cached view immediately
 *   and revalidate in the background (no blocking fetch, no spinner).
 * - Foreground polls probe the cheap sync-status endpoint first and skip the
 *   full 5-request dataset reload when `lastSyncAt` has not moved.
 * - Rebuilt data is stabilized against the previous reference so unchanged
 *   fields (heatmap window, model rows, …) keep their identity and memoized
 *   charts skip re-rendering.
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
  const [revision, setRevision] = useState(0);
  /** Largest range (days) already ensure'd this session — shrinking skips ensure. */
  const ensuredMaxDaysRef = useRef(0);
  const lastFetchedRangeKeyRef = useRef<string | null>(null);
  const lastRequestedScopeRef = useRef<string | null>(null);
  const lastRevisionRef = useRef<number | null>(null);
  const cachedHourlyDaysRef = useRef(0);
  const rangeFetchInFlightRef = useRef(false);
  const completedViewRef = useRef<{ scopeKey: string; rangeKey: string; state: DashboardDataState } | null>(null);
  const dataRef = useRef<DashboardData>(emptyDashboardData);
  const rangeCacheRef = useRef(new Map<string, RangeCacheEntry>());
  /** `lastSyncAt` seen on the most recent full fetch — poll freshness probe. */
  const lastSeenSyncAtRef = useRef<string | null>(null);
  const [state, setState] = useState<DashboardDataState>(() => ({
    data: emptyDashboardData,
    source: 'api',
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
    const fetchDays = resolveDashboardFetchDays(rangeDays, selectedDate, new Date(), dateRange);
    const needsEnsure = collectDays > ensuredMaxDaysRef.current;
    const isEmpty = (data: DashboardData) => data === emptyDashboardData;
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
      // Tab switch back to a visited range: render the cached view now and
      // revalidate in the background without loading/refreshing overlays.
      dataRef.current = cachedEntry.data;
      setState({
        data: cachedEntry.data,
        source: 'api',
        loading: false,
        refreshing: false,
        syncingRange: false,
        error: cachedEntry.error,
      });
    } else {
      setState((current) => {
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
    }

    const applyResult = (next: DashboardDataState) => {
      startTransition(() => {
        if (cancelled) return;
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
        lastSeenSyncAtRef.current =
          dataset.syncStatus?.lastSyncAt ?? lastSeenSyncAtRef.current;

        const hasUsageRows = dataset.dailyRows.length > 0;
        if (hasUsageRows) {
          const built = buildDashboardDataFromDataset(dataset, rangeDays, dateRange);
          const data = dataRef.current === emptyDashboardData
            ? built : stabilizeDashboardData(dataRef.current, built);
          rememberRangeValue(rangeCacheRef.current, cacheKey, { data, error: null });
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

        const emptyError = '当前时间范围暂无用量记录';
        rememberRangeValue(rangeCacheRef.current, cacheKey, {
          data: emptyDashboardData,
          error: emptyError,
        });
        applyResult({
          data: emptyDashboardData,
          source: 'api',
          loading: false,
          refreshing: false,
          syncingRange: false,
          error: emptyError,
        });
      } catch (error: unknown) {
        if (cancelled) return;
        rangeFetchInFlightRef.current = false;
        const message =
          error instanceof Error ? error.message : 'LOAD_FAILED';
        if (cachedEntry) {
          // Background revalidation failed — keep showing the cached view.
          startTransition(() => {
            if (cancelled) return;
            lastFetchedRangeKeyRef.current = rangeKey;
            setState((current) => ({
              ...current,
              loading: false,
              refreshing: false,
              syncingRange: false,
              error: message,
            }));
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
  }, [enabled, rangeKey, cacheKey, scopeKey, rangeDays, selectedDate, dateRange, collectDays, revision]);

  useEffect(() => {
    if (!enabled) return;
    let probing = false;

    const maybeReload = () => {
      if (document.visibilityState === 'hidden') return;
      if (rangeFetchInFlightRef.current || probing) return;
      probing = true;
      void (async () => {
        let changed = true;
        try {
          // Cheap freshness probe: skip the full 5-request dataset reload
          // when the runtime has not synced since our last fetch.
          const status = await fetchSyncStatus();
          const stamp = status.lastSyncAt ?? null;
          changed = stamp == null || stamp !== lastSeenSyncAtRef.current;
        } catch {
          // sync-status unavailable — fall back to a full reload.
        } finally {
          probing = false;
        }
        if (changed) reload();
      })();
    };

    return subscribeAutomaticRefresh(maybeReload, {
      // Prices can change while the window is hidden without advancing lastSyncAt.
      onFocus: () => {
        if (document.visibilityState === 'visible' && !rangeFetchInFlightRef.current) reload();
      },
    });
  }, [enabled, reload]);

  const rangeChanged = enabled && lastFetchedRangeKeyRef.current !== null && lastFetchedRangeKeyRef.current !== rangeKey;
  const cachedView = rangeCacheRef.current.get(cacheKey);
  return {
    ...state,
    hasReading: Boolean(cachedView),
    ...(cachedView ? { data: cachedView.data, error: lastRequestedScopeRef.current === scopeKey ? state.error : cachedView.error, loading: false } : {}),
    loading: enabled ? (cachedView ? false : state.loading) : false,
    refreshing: !enabled || cachedView ? false : state.refreshing || rangeChanged,
    reload,
  };
}
