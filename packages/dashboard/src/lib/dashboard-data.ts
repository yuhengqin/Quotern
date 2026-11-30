import type {
  DashboardDailyUsageRow,
  DashboardData,
  DashboardDataWithTrends,
  DashboardMetricTrends,
  DashboardUsageSummary,
} from './dashboard-model.ts';
import { mergeRequestCount, mergeKnownRequestCount } from './local-metric-details.ts';
import { type DashboardHourlyUsageRow, buildRollingHourlyRows, buildFilledHourlyForDate, weekdayForDate, parseUtcDate } from './dashboard-hourly.ts';
import { dashboardNow } from './demo-runtime.ts';
import { previousRollingRange, type DashboardDateRange } from 'quotern-core/dashboard-range';
import { HEATMAP_LOOKBACK_DAYS } from 'quotern-core/dashboard-range';
import { localDateAndHour } from 'quotern-core/timezone';
import { emptyDashboardData } from './dashboard-mock-data.ts';
import { addLocalDays } from 'quotern-core/timezone';
import type {
  DailyUsageRow,
  HourlyUsageRow,
  UsageDataset,
} from './api.ts';
import {
  aggregateUsage,
  buildMetricChanges,
  buildProjectModelUsage,
  buildToolModelUsage,
  dashboardMockData,
} from './dashboard-mock-data.ts';
import {
  localDateDaysAgo,
  localDateNow,
  localHourNow,
} from './stats-timezone.ts';
import { buildDistributions, buildSummaryFromRange, projectDailyBreakdown } from './dashboard-breakdown.ts';

/**
 * Project the root usage-page dataset into the richer visual Dashboard model.
 *
 * Daily / summary / model totals come from the API. Hourly charts use real
 * `tud-usage-hourly` buckets in Asia/Shanghai — unused hours stay 0.
 * Input/output/cache ratios on daily rows still use sample templates where
 * the API does not expose those dimensions.
 *
 * Callers should fetch at least `HEATMAP_LOOKBACK_DAYS` of daily history for
 * the heatmap, and enough hourly history to cover the selected range (expand
 * on date drill-down). Model breakdown follows `rangeDays` only.
 */
/** Keep only hour buckets that have already started (stats timezone). */
export function clipHourlyRowsToNow(
  rows: DashboardHourlyUsageRow[],
  now = dashboardNow(),
): DashboardHourlyUsageRow[] {
  const upToHour = localHourNow(undefined, now);
  return rows.filter((row) => row.hour <= upToHour);
}

/** Sample/fallback dataset with today's hourly curve clipped to now. */
export function withClippedTodayHourly(
  data: DashboardDataWithTrends,
  now = dashboardNow(),
): DashboardDataWithTrends {
  return {
    ...data,
    todayHourlyUsage: clipHourlyRowsToNow(data.todayHourlyUsage, now),
  };
}

export function buildDashboardDataFromDataset(
  dataset: UsageDataset,
  rangeDays: number,
  dateRange?: DashboardDateRange | null,
): DashboardDataWithTrends {
  if (dataset.dailyRows.length === 0) {
    return dateRange ? emptyDashboardData : withClippedTodayHourly(dashboardMockData);
  }

  // Calendar window (Asia/Shanghai), not sparse-array slice — a day with no
  // usage is absent from dailyRows, so slice(-1) would wrongly pick yesterday.
  const today = localDateNow();
  const rangeEnd = dateRange?.end ?? today;
  const rangeStart = dateRange?.start ?? localDateDaysAgo(rangeDays);
  const selectedApiDays = dataset.window?.dailyRows ?? dataset.dailyRows.filter(
    (row) => row.date >= rangeStart && row.date <= rangeEnd,
  );

  const comparisonStart = addLocalDays(rangeStart, -rangeDays);
  const availableFromDate = /^\d{4}-\d{2}-\d{2}$/.test(dataset.summary.statsSince)
    ? dataset.summary.statsSince : localDateAndHour(dataset.summary.statsSince).date;
  const heatmapStart = dateRange && comparisonStart < localDateDaysAgo(HEATMAP_LOOKBACK_DAYS)
    ? comparisonStart : localDateDaysAgo(HEATMAP_LOOKBACK_DAYS);
  const heatmapApiDays = dataset.dailyRows.filter(
    (row) => row.date >= heatmapStart && row.date <= today,
  );
  const selectedModels = dataset.modelRows.filter((row) => row.tokens > 0);
  const rangeSummary = buildSummaryFromRange(
    selectedApiDays,
    selectedModels,
    dataset.syncStatus?.statsSince || dataset.summary.statsSince,
    today,
    {
      tokens: dataset.summary.todayTokens,
      costUsd: dataset.summary.todayCostUsd,
    },
  );
  const allDailyUsage = selectedApiDays.map(normalizeDailyRow);
  const heatmapDailyUsage = heatmapApiDays.map(normalizeDailyRow);
  const heatmapDays = heatmapApiDays.map((row) => ({
    ...row,
    models: row.models ?? {},
    projects: row.projects,
  }));
  const dailyUsage = buildRecentSevenDays(allDailyUsage);
  const summary = aggregateDailyRows(allDailyUsage);
  const hourlyApiRows = dataset.hourlyRows ?? [];
  const todayHourlyUsage = dateRange?.fromTime ? buildRollingHourlyRows(dataset.window?.hourlyRows ?? [], dateRange) : buildFilledHourlyForDate(
    hourlyApiRows,
    rangeEnd,
    rangeEnd === today ? localHourNow() : 23,
  );

  return {
    ...(dateRange?.fromTime ? { rollingRange: dateRange, rangeDailyApiRows: selectedApiDays, rangeHourlyApiRows: dataset.window?.hourlyRows ?? [], previousHourlyApiRows: dataset.window?.previousHourlyRows ?? [] } : {}),
    availableFromDate,
    availableFromTime: dataset.summary.statsSince,
    summary,
    rangeDailyUsage: allDailyUsage,
    heatmapDailyUsage,
    heatmapDays,
    modelRows: selectedModels,
    hourlyApiRows,
    todayHourlyUsage,
    dailyUsage,
    hourlyUsage: [],
    changes: buildMetricChanges(allDailyUsage),
    metricTrends: dateRange?.fromTime
      ? Date.parse(previousRollingRange(dateRange).fromTime!) < Date.parse(dataset.summary.statsSince)
        ? { inputTokens: null, outputTokens: null, totalTokens: null, totalCostUsd: null }
        : buildMetricTrendSet(aggregateUsage(todayHourlyUsage), aggregateUsage(buildRollingHourlyRows(dataset.window?.previousHourlyRows ?? [], previousRollingRange(dateRange))))
      : buildMetricTrends(
      dataset.dailyRows,
      dataset.hourlyRows ?? [],
      rangeDays,
      dateRange,
      availableFromDate,
    ),
    distributions: buildDistributions(
      rangeSummary.bySource,
      selectedModels,
      dataset.projectRows,
      summary,
    ),
    toolModelUsage: buildToolModelUsage(
      rangeSummary.bySource,
      summary.totalTokens,
    ),
    projectModelUsage: buildProjectModelUsage(
      dataset.projectRows,
      summary.totalTokens,
    ),
  };
}

/**
 * Client-side single-day projection from heatmap history.
 * Keeps full `heatmapDays` / sparkline `dailyUsage`; scopes summary, trends,
 * tool/model panels, and distributions to `date` (YYYY-MM-DD, Asia/Shanghai).
 */
export function projectDashboardForDate(
  data: DashboardData,
  date: string,
): DashboardDataWithTrends {
  const apiDay = data.heatmapDays.find((row) => row.date === date);
  const existingDaily = data.heatmapDailyUsage.find((row) => row.date === date);
  const dayApi: DailyUsageRow = apiDay ?? {
    date,
    tokens: existingDaily?.totalTokens ?? 0,
    costUsd: existingDaily?.costUsd ?? 0,
    models: {},
  };
  const dailyRow =
    existingDaily ??
    normalizeDailyRow(dayApi, data.heatmapDailyUsage.length);

  const { modelRows, projectRows } = projectDailyBreakdown(dayApi, data.modelRows);
  const today = localDateNow();
  const rangeSummary = buildSummaryFromRange([dayApi], modelRows, '', today);
  // Daily payloads contain source evidence but only token totals per model.
  // Never reuse the range's model breakdown for a single-day projection.
  const daySources = new Map(dayApi.sources?.map((row) => [row.source, row]));
  const sourceRows = rangeSummary.bySource.map((row) => {
    const dailySource = daySources.get(row.source);
    return {
      ...row,
      localMetrics: dailySource?.tokens === row.tokens
        ? dailySource.localMetrics
        : undefined,
    };
  });
  const summary = aggregateDailyRows([dailyRow]);
  const upToHour = date === today ? localHourNow() : undefined;
  const dayHourlyUsage = buildFilledHourlyForDate(
    data.hourlyApiRows,
    date,
    upToHour,
  );

  return {
    ...data,
    summary,
    rangeDailyUsage: [dailyRow],
    modelRows,
    todayHourlyUsage: dayHourlyUsage,
    hourlyUsage: [],
    changes: buildMetricChanges([dailyRow]),
    metricTrends: buildDayMetricTrends(date, data.heatmapDailyUsage),
    distributions: buildDistributions(
      sourceRows,
      modelRows,
      projectRows,
      summary,
    ),
    toolModelUsage: buildToolModelUsage(
      sourceRows,
      summary.totalTokens,
    ),
    projectModelUsage: buildProjectModelUsage(
      projectRows,
      summary.totalTokens,
    ),
  };
}

function normalizeDailyRow(
  row: DailyUsageRow,
  index = 0,
): DashboardDailyUsageRow {
  const hasRealBreakdown =
    row.inputTokens != null ||
    row.outputTokens != null ||
    row.cachedInputTokens != null ||
    row.cacheCreationInputTokens != null;

  let inputTokens: number;
  let outputTokens: number;
  let cachedInputTokens: number;
  let cacheCreationInputTokens: number;

  if (hasRealBreakdown) {
    // Local/daily API `inputTokens` is uncached input; cache read is separate.
    inputTokens = Math.max(0, row.inputTokens ?? 0);
    outputTokens = Math.max(0, row.outputTokens ?? 0);
    cachedInputTokens = Math.max(0, row.cachedInputTokens ?? 0);
    cacheCreationInputTokens = Math.max(0, row.cacheCreationInputTokens ?? 0);
  } else {
    // Legacy payloads without I/O: keep a stable visual split from total only.
    // Estimated `inputTokens` still means gross input (cache as a subset).
    const template =
      dashboardMockData.dailyUsage[index % dashboardMockData.dailyUsage.length];
    const inputRatio = safeRatio(
      template.inputTokens,
      template.totalTokens,
      0.78,
    );
    const cacheRatio = safeRatio(
      template.cachedInputTokens,
      template.inputTokens,
      0.2,
    );
    inputTokens = Math.round(row.tokens * inputRatio);
    outputTokens = Math.max(0, row.tokens - inputTokens);
    cachedInputTokens = Math.min(
      inputTokens,
      Math.round(inputTokens * cacheRatio),
    );
    cacheCreationInputTokens = 0;
  }

  const uncachedInputTokens = hasRealBreakdown
    ? inputTokens
    : Math.max(0, inputTokens - cachedInputTokens);

  const durationMinutes = Math.round(
    (hasRealBreakdown ? inputTokens + outputTokens : row.tokens) *
      safeRatio(
        dashboardMockData.summary.totalDurationMinutes,
        dashboardMockData.summary.totalTokens,
        0,
      ),
  );

  return {
    day: weekdayForDate(row.date),
    date: row.date,
    dateLabel: formatDateLabel(row.date),
    inputTokens: hasRealBreakdown ? inputTokens : uncachedInputTokens,
    cachedInputTokens,
    cacheCreationInputTokens,
    uncachedInputTokens,
    outputTokens,
    // 总 Token 用 API 五类之和；有真实 I/O 时输入/输出可小于总（cache 等不进两卡）。
    totalTokens: row.tokens,
    costUsd: roundCostPrecision(row.costUsd),
    ...(row.unpricedTokens && row.unpricedTokens > 0 ? { unpricedTokens: row.unpricedTokens } : {}),
    durationMinutes,
    ...(row.localMetrics
      ? {
          requestCount: row.localMetrics.requestCount,
          knownRequestCount: row.localMetrics.knownRequestCount,
        }
      : {}),
  };
}

function buildRecentSevenDays(
  rows: DashboardDailyUsageRow[],
): DashboardDailyUsageRow[] {
  const byDate = new Map(rows.map((row) => [row.date, row]));
  const endDate = parseUtcDate(rows.at(-1)?.date ?? localDateNow());

  return Array.from({ length: 7 }, (_, index) => {
    const date = new Date(endDate);
    date.setUTCDate(endDate.getUTCDate() - (6 - index));
    const isoDate = date.toISOString().slice(0, 10);
    const existing = byDate.get(isoDate);
    if (existing) return existing;

    return {
      day: weekdayForDate(isoDate),
      date: isoDate,
      dateLabel: formatDateLabel(isoDate),
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      durationMinutes: 0,
    };
  });
}

function aggregateDailyRows(
  rows: DashboardDailyUsageRow[],
): DashboardUsageSummary {
  const totals = rows.reduce<DashboardUsageSummary>(
    (current, row) => ({
      inputTokens: current.inputTokens + row.inputTokens,
      outputTokens: current.outputTokens + row.outputTokens,
      cachedInputTokens: current.cachedInputTokens + row.cachedInputTokens,
      cacheCreationInputTokens:
        current.cacheCreationInputTokens + row.cacheCreationInputTokens,
      totalTokens: current.totalTokens + row.totalTokens,
      totalCostUsd: current.totalCostUsd + row.costUsd,
      totalDurationMinutes:
        current.totalDurationMinutes + row.durationMinutes,
      requestCount: mergeRequestCount(current.requestCount, row.requestCount),
      knownRequestCount: mergeKnownRequestCount(
        current.knownRequestCount,
        row.knownRequestCount,
      ),
    }),
    {
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      totalTokens: 0,
      totalCostUsd: 0,
      totalDurationMinutes: 0,
    },
  );

  return {
    ...totals,
    totalCostUsd: roundCostPrecision(totals.totalCostUsd),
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
  dateRange?: DashboardDateRange | null,
  availableFromDate?: string,
): DashboardMetricTrends {
  const today = dateRange?.end ?? localDateNow();
  if (availableFromDate && addLocalDays(today, -(rangeDays === 1 ? 1 : 2 * rangeDays - 1)) < availableFromDate) {
    return { inputTokens: null, outputTokens: null, totalTokens: null, totalCostUsd: null };
  }
  if (rangeDays === 1 && (!dateRange || today === localDateNow())) {
    const currentHour = localHourNow();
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
      .map(normalizeDailyRow),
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

function formatDateLabel(value: string) {
  const [, month = '', day = ''] = value.slice(0, 10).split('-');
  return `${Number(month)}/${Number(day)}`;
}

function roundCostPrecision(value: number) {
  return Math.round(value * 1e8) / 1e8;
}

function safeRatio(part: number, total: number, fallback: number) {
  return total > 0 ? part / total : fallback;
}
