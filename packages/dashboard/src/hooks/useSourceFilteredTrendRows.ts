import { useCallback, useMemo } from 'react';
import type { UsageTrend } from 'quotern-core';
import { addLocalDays } from 'quotern-core/timezone';
import { request } from '@/lib/api';
import { appendDashboardRangeQuery, previousRollingRange, type DashboardDateRange } from 'quotern-core/dashboard-range';
import { dashboardRangeScopeKey } from 'quotern-core/dashboard-range';
import { localDateDaysAgo, localDateNow, localHourNow } from '@/lib/stats-timezone';
import { useCachedRangeQuery } from './useCachedRangeQuery';
import { projectSourceFilteredTrend, type SourceFilteredTrendData } from '../lib/usage-trend-rows';

async function fetchTrend(
  granularity: 'hourly' | 'daily',
  range: DashboardDateRange,
  sourceKey: string,
): Promise<UsageTrend> {
  const params = new URLSearchParams({ granularity });
  appendDashboardRangeQuery(params, range);
  if (sourceKey) params.set('sources', sourceKey);
  return request<UsageTrend>(`/functions/tud-usage-trend?${params}`, {
    signal: AbortSignal.timeout(30_000),
  });
}

function dayDiff(fromDate: string, toDate: string): number {
  return Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / 86_400_000);
}

/** Fetch exact per-source usage trends so tool filtering never scales combined day costs. */
export function useSourceFilteredTrendRows(opts: {
  days: number;
  selectedDate: string | null;
  dateRange: DashboardDateRange | null;
  sources: readonly string[];
  enabled: boolean;
  availableFromDate?: string;
  availableFromTime?: string;
  maxHourlyHour?: number;
  snapshot?: object;
}): {
  data: SourceFilteredTrendData | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
} {
  const {
    days,
    selectedDate,
    dateRange,
    sources,
    enabled,
    availableFromDate,
    availableFromTime,
    maxHourlyHour,
    snapshot,
  } = opts;
  const rollingRange = !selectedDate && dateRange?.fromTime ? dateRange : null;
  const prevRolling = rollingRange ? previousRollingRange(rollingRange) : null;
  const dayScoped = selectedDate != null || Boolean(dateRange && days === 1 && dateRange.end !== localDateNow());
  const hourly = Boolean(rollingRange) || dayScoped || days === 1;
  const today = localDateNow();
  const rangeEnd = selectedDate ?? dateRange?.end ?? today;
  const rangeStart = selectedDate ?? dateRange?.start ?? localDateDaysAgo(days);
  const upToHour = maxHourlyHour ?? (rangeEnd === today ? localHourNow() : 23);

  const sourceKey = [...sources].sort().join(',');
  const active = enabled && sourceKey.length > 0;
  const baseKey = rollingRange
    ? `rolling:${rollingRange.fromTime}:${rollingRange.toTime}`
    : `${rangeStart}:${rangeEnd}`;
  const scopeBase = dashboardRangeScopeKey(
    days,
    selectedDate ? { start: selectedDate, end: selectedDate } : dateRange,
  );
  const key = `${days}|${baseKey}|${sourceKey}|${hourly ? 'hourly' : 'daily'}`;
  const scopeKey = `filtered:${scopeBase}|${sourceKey}|${hourly ? 'hourly' : 'daily'}`;

  const load = useCallback(async (): Promise<{
    currentTrend: UsageTrend;
    previousTrend?: UsageTrend;
  }> => {
    if (rollingRange && prevRolling) {
      const needComparison = !(
        (availableFromTime && Date.parse(availableFromTime) > Date.parse(prevRolling.fromTime!)) ||
        (availableFromDate && prevRolling.start < availableFromDate)
      );
      if (needComparison) {
        const currentTrend = await fetchTrend(
          'hourly',
          {
            start: prevRolling.start,
            end: rollingRange.end,
            fromTime: prevRolling.fromTime,
            toTime: rollingRange.toTime,
          },
          sourceKey,
        );
        return { currentTrend };
      }
      return { currentTrend: await fetchTrend('hourly', rollingRange, sourceKey) };
    }

    if (hourly) {
      const prevDate = addLocalDays(rangeEnd, -1);
      const needComparison = !availableFromDate || prevDate >= availableFromDate;
      const currentTrend = await fetchTrend(
        'hourly',
        { start: needComparison ? prevDate : rangeEnd, end: rangeEnd },
        sourceKey,
      );
      return { currentTrend };
    }

    const previousStart = addLocalDays(rangeStart, -days);
    const previousEnd = addLocalDays(rangeStart, -1);
    const needComparison = !availableFromDate || previousStart >= availableFromDate;
    if (!needComparison) {
      return { currentTrend: await fetchTrend('daily', { start: rangeStart, end: rangeEnd }, sourceKey) };
    }
    if (dayDiff(previousStart, rangeEnd) <= 366) {
      return {
        currentTrend: await fetchTrend('daily', { start: previousStart, end: rangeEnd }, sourceKey),
      };
    }
    const [currentTrend, previousTrend] = await Promise.all([
      fetchTrend('daily', { start: rangeStart, end: rangeEnd }, sourceKey),
      fetchTrend('daily', { start: previousStart, end: previousEnd }, sourceKey),
    ]);
    return { currentTrend, previousTrend };
  }, [
    availableFromDate,
    availableFromTime,
    days,
    hourly,
    prevRolling,
    rangeEnd,
    rangeStart,
    rollingRange,
    sourceKey,
  ]);

  const query = useCachedRangeQuery(scopeKey, key, load, active, { snapshot });

  const projected = useMemo(() => {
    if (!active || !query.data) return null;
    return projectSourceFilteredTrend({
      currentTrend: query.data.currentTrend,
      previousTrend: query.data.previousTrend,
      rangeDays: dayScoped ? 1 : days,
      rangeStart,
      rangeEnd,
      hourly,
      upToHour,
      availableFromDate,
      availableFromTime,
      rollingRange,
      previousRollingRange: prevRolling,
    });
  }, [
    active,
    availableFromDate,
    availableFromTime,
    dayScoped,
    days,
    hourly,
    prevRolling,
    query.data,
    rangeEnd,
    rangeStart,
    rollingRange,
    upToHour,
  ]);

  return {
    data: projected,
    retry: query.retry,
    loading: active && query.loading,
    error: active && query.error ? '数据加载失败' : null,
  };
}
