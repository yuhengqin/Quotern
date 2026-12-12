import type { UsageDataset } from '@quotern/dashboard-shared/usage-dataset';
import type { DailyUsageRow, HourlyUsageRow } from 'quotern-core';
import { previousRollingRange, type DashboardDateRange } from 'quotern-core/dashboard-range';
import { addLocalDays } from 'quotern-core/timezone';
import { buildRollingHourlyRows, weekdayForDate, type DashboardHourlyUsageRow } from './dashboard-hourly.ts';
import { aggregateUsage, buildMetricChanges, buildToolModelUsage, dashboardMockData, emptyDashboardData } from './dashboard-mock-data.ts';
import type {
  DashboardDailyUsageRow, DashboardData, DashboardDataWithTrends, DashboardMetricTrends, DashboardUsageSummary,
} from './dashboard-model.ts';
import {
  aggregateDailyRows, clipHourlyRowsToNow as clipHours, normalizeDailyRow, projectUsageDay, projectUsageRange,
  withClippedTodayHourly as clipToday, type ProjectionHost,
} from './dashboard-projection.ts';
import { dashboardNow } from './demo-runtime.ts';
import { localDateNow, localHourNow } from './stats-timezone.ts';

const browser: ProjectionHost = {
  buildMetricChanges,
  buildToolModelUsage,
  minutesPerToken: safeRatio(dashboardMockData.summary.totalDurationMinutes, dashboardMockData.summary.totalTokens, 0),
  legacyRatios(index) {
    const template = dashboardMockData.dailyUsage[index % dashboardMockData.dailyUsage.length];
    return {
      inputRatio: safeRatio(template.inputTokens, template.totalTokens, 0.78),
      cacheRatio: safeRatio(template.cachedInputTokens, template.inputTokens, 0.2),
    };
  },
};

export function clipHourlyRowsToNow(rows: DashboardHourlyUsageRow[], now = dashboardNow()) {
  return clipHours(rows, now);
}

export function withClippedTodayHourly(data: DashboardDataWithTrends, now = dashboardNow()) {
  return clipToday(data, now);
}

export function buildDashboardDataFromDataset(
  dataset: UsageDataset,
  rangeDays: number,
  dateRange?: DashboardDateRange | null,
): DashboardDataWithTrends {
  if (!dataset.dailyRows.length) return dateRange ? emptyDashboardData : withClippedTodayHourly(dashboardMockData);
  const now = dashboardNow();
  const data = projectUsageRange(dataset, rangeDays, dateRange, now, browser);
  const previous = dateRange?.fromTime ? previousRollingRange(dateRange) : null;
  const metricTrends = previous
    ? Date.parse(previous.fromTime!) < Date.parse(dataset.summary.statsSince)
      ? { inputTokens: null, outputTokens: null, totalTokens: null, totalCostUsd: null }
      : buildMetricTrendSet(aggregateUsage(data.todayHourlyUsage),
          aggregateUsage(buildRollingHourlyRows(dataset.window?.previousHourlyRows ?? [], previous)))
    : buildMetricTrends(dataset.dailyRows, dataset.hourlyRows ?? [], rangeDays, dateRange, data.availableFromDate, now);
  return { ...data, metricTrends };
}

export function projectDashboardForDate(data: DashboardData, date: string): DashboardDataWithTrends {
  return {
    ...projectUsageDay(data, date, dashboardNow(), browser),
    metricTrends: buildDayMetricTrends(date, data.heatmapDailyUsage),
  };
}

/**
 * Overview ring-ratio (authoritative): selected period vs the immediately
 * preceding period of the same length. 1D uses hour-clipped today vs yesterday.
 */
function buildMetricTrends(
  dailyRows: DailyUsageRow[],
  hourlyRows: HourlyUsageRow[],
  rangeDays: number,
  dateRange: DashboardDateRange | null | undefined,
  availableFromDate: string | undefined,
  now: Date,
): DashboardMetricTrends {
  const today = dateRange?.end ?? localDateNow(undefined, now);
  if (availableFromDate && addLocalDays(today, -(rangeDays === 1 ? 1 : 2 * rangeDays - 1)) < availableFromDate) {
    return { inputTokens: null, outputTokens: null, totalTokens: null, totalCostUsd: null };
  }
  if (rangeDays === 1 && (!dateRange || today === localDateNow(undefined, now))) {
    const currentHour = localHourNow(undefined, now);
    const previousDay = addLocalDays(today, -1);
    return buildMetricTrendSet(
      sumHourlyMetrics(hourlyRows, today, currentHour),
      sumHourlyMetrics(hourlyRows, previousDay, currentHour),
    );
  }

  const currentStart = addLocalDays(today, -(rangeDays - 1));
  const previousStart = addLocalDays(currentStart, -rangeDays);
  const previousEnd = addLocalDays(currentStart, -1);
  return buildMetricTrendSet(
    sumDailyMetrics(dailyRows, currentStart, today),
    sumDailyMetrics(dailyRows, previousStart, previousEnd),
  );
}

/** A heatmap day uses the preceding calendar day as its comparison baseline. */
function buildDayMetricTrends(
  date: string,
  rows: DashboardDailyUsageRow[],
): DashboardMetricTrends {
  const current = rows.find((row) => row.date === date);
  const previousDate = addLocalDays(date, -1);
  const previous = rows.find((row) => row.date === previousDate);
  return buildMetricTrendSet(
    aggregateDailyRows(current ? [current] : []),
    aggregateDailyRows(previous ? [previous] : []),
  );
}

function sumDailyMetrics(
  rows: DailyUsageRow[],
  from: string,
  to: string,
): DashboardUsageSummary {
  return aggregateDailyRows(
    rows
      .filter((row) => row.date >= from && row.date <= to)
      .map((row, index) => normalizeDailyRow(row, index, browser)),
  );
}

function sumHourlyMetrics(
  rows: HourlyUsageRow[],
  date: string,
  throughHour: number,
): DashboardUsageSummary {
  return aggregateUsage(
    rows
      .filter((row) => row.date === date && row.hour <= throughHour)
      .map((row) => ({
        day: weekdayForDate(row.date),
        hour: row.hour,
        hourLabel: String(row.hour).padStart(2, '0'),
        inputTokens: row.inputTokens,
        cachedInputTokens: row.cachedInputTokens,
        outputTokens: row.outputTokens,
        totalTokens: row.tokens,
        costUsd: row.costUsd,
        durationMinutes: 0,
        ...(row.localMetrics
          ? {
              requestCount: row.localMetrics.requestCount,
              knownRequestCount: row.localMetrics.knownRequestCount,
            }
          : {}),
      })),
  );
}

function buildMetricTrendSet(
  current: DashboardUsageSummary,
  previous: DashboardUsageSummary,
): DashboardMetricTrends {
  return {
    inputTokens: buildMetricTrend(current.inputTokens, previous.inputTokens),
    outputTokens: buildMetricTrend(current.outputTokens, previous.outputTokens),
    totalTokens: buildMetricTrend(current.totalTokens, previous.totalTokens),
    totalCostUsd: buildMetricTrend(current.totalCostUsd, previous.totalCostUsd),
  };
}

function buildMetricTrend(
  current: number,
  previous: number,
): DashboardMetricTrends['totalTokens'] {
  if (current <= 0 || previous <= 0) return null;
  return {
    changePct: ((current - previous) / previous) * 100,
    changeValue: current - previous,
  };
}

function safeRatio(part: number, total: number, fallback: number) {
  return total > 0 ? part / total : fallback;
}
