import type { DashboardDailyUsageRow, DashboardData, DashboardUsageSummary } from '../../../../../packages/dashboard/src/lib/dashboard-model.ts';
import { buildRollingHourlyRows, buildFilledHourlyForDate, weekdayForDate, parseUtcDate, type DashboardHourlyUsageRow } from '../../../../../packages/dashboard/src/lib/dashboard-hourly.ts';
import { mergeRequestCount, mergeKnownRequestCount } from '../../../../../packages/dashboard/src/lib/local-metric-details.ts';
import { addLocalDays } from 'quotern-core/timezone';
import type { DashboardDateRange } from 'quotern-core/dashboard-range';
import { HEATMAP_LOOKBACK_DAYS } from 'quotern-core/dashboard-range';
import { localDateAndHour } from 'quotern-core/timezone';
import type {
  DailyUsageRow,
  UsageDataset,
} from './api.ts';
import {
  buildMetricChanges,
  buildProjectModelUsage,
  buildToolModelUsage,
  emptyDashboardData,
} from './dashboard-mock-data.js';
import {
  localDateDaysAgo,
  localDateNow,
  localHourNow,
} from './stats-timezone.js';
import { buildDistributions, buildSummaryFromRange, projectDailyBreakdown } from '../../../../../packages/dashboard/src/lib/dashboard-breakdown.ts';

/**
 * Project the root usage-page dataset into the richer visual Dashboard model.
 *
 * Daily / summary / model totals come from the API. Hourly charts use real
 * `tud-usage-hourly` buckets in Asia/Shanghai — unused hours stay 0.
 *
 * Callers should fetch at least `HEATMAP_LOOKBACK_DAYS` of daily history for
 * the heatmap, and enough hourly history to cover the selected range (expand
 * on date drill-down). Model breakdown follows `rangeDays` only.
 */
/** Keep only hour buckets that have already started (stats timezone). */
export function clipHourlyRowsToNow(
  rows: DashboardHourlyUsageRow[],
  now = new Date(),
): DashboardHourlyUsageRow[] {
  const upToHour = localHourNow(undefined, now);
  return rows.filter((row) => row.hour <= upToHour);
}

/** Sample/fallback dataset with today's hourly curve clipped to now. */
export function withClippedTodayHourly(
  data: DashboardData,
  now = new Date(),
): DashboardData {
  return {
    ...data,
    todayHourlyUsage: clipHourlyRowsToNow(data.todayHourlyUsage, now),
  };
}

export function buildDashboardDataFromDataset(
  dataset: UsageDataset,
  rangeDays: number,
  dateRange?: DashboardDateRange | null,
): DashboardData {
  if (dataset.dailyRows.length === 0) {
    return emptyDashboardData;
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
): DashboardData {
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
  _index = 0,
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
    // Estimated `inputTokens` still means gross input (cache as a subset).
    const inputRatio = 0.78;
    const cacheRatio = 0.2;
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
    durationMinutes: 0,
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
  return rows.reduce<DashboardUsageSummary>(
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
}

function formatDateLabel(value: string) {
  const [, month = '', day = ''] = value.slice(0, 10).split('-');
  return `${Number(month)}/${Number(day)}`;
}

function roundCostPrecision(value: number) {
  return Math.round(value * 1e8) / 1e8;
}
