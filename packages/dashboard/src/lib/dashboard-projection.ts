import type { UsageDataset } from '@quotern/dashboard-shared/usage-dataset';
import type { DailyUsageRow } from 'quotern-core';
import { HEATMAP_LOOKBACK_DAYS, type DashboardDateRange } from 'quotern-core/dashboard-range';
import { addLocalDays, localDateAndHour, localDateDaysAgo, localDateNow, localHourNow } from 'quotern-core/timezone';
import { buildDistributions, buildProjectModelUsage, buildSummaryFromRange, projectDailyBreakdown } from './dashboard-breakdown.ts';
import { buildFilledHourlyForDate, buildRollingHourlyRows, parseUtcDate, weekdayForDate, type DashboardHourlyUsageRow } from './dashboard-hourly.ts';
import type {
  DashboardDailyUsageRow, DashboardData, DashboardMetricChanges, DashboardToolUsageInput, DashboardToolUsageRow, DashboardUsageSummary,
} from './dashboard-model.ts';
import { mergeKnownRequestCount, mergeRequestCount } from './local-metric-details.ts';

/** Only legacy estimates, metric comparisons and tool presentation differ by host. */
export interface ProjectionHost {
  legacyRatios(index: number): { inputRatio: number; cacheRatio: number };
  minutesPerToken: number;
  buildMetricChanges(rows: DashboardDailyUsageRow[]): DashboardMetricChanges;
  buildToolModelUsage(rows: DashboardToolUsageInput[], totalTokens: number): DashboardToolUsageRow[];
}

/** Keep only hour buckets that have already started (stats timezone). */
export function clipHourlyRowsToNow(
  rows: DashboardHourlyUsageRow[],
  now = new Date(),
): DashboardHourlyUsageRow[] {
  const upToHour = localHourNow(undefined, now);
  return rows.filter((row) => row.hour <= upToHour);
}

/** Sample/fallback dataset with today's hourly curve clipped to now. */
export function withClippedTodayHourly<T extends DashboardData>(
  data: T,
  now = new Date(),
): T {
  return {
    ...data,
    todayHourlyUsage: clipHourlyRowsToNow(data.todayHourlyUsage, now),
  };
}

/** Both callers decide how to handle an empty dataset before projecting actual usage. */
export function projectUsageRange(
  dataset: UsageDataset,
  rangeDays: number,
  dateRange: DashboardDateRange | null | undefined,
  now: Date,
  host: ProjectionHost,
): DashboardData {
  // Calendar window (Asia/Shanghai), not sparse-array slice — a day with no
  // usage is absent from dailyRows, so slice(-1) would wrongly pick yesterday.
  const today = localDateNow(undefined, now);
  const rangeEnd = dateRange?.end ?? today;
  const rangeStart = dateRange?.start ?? localDateDaysAgo(rangeDays, undefined, now);
  const selectedApiDays = dataset.window?.dailyRows ?? dataset.dailyRows.filter(
    (row) => row.date >= rangeStart && row.date <= rangeEnd,
  );

  const comparisonStart = addLocalDays(rangeStart, -rangeDays);
  const availableFromDate = /^\d{4}-\d{2}-\d{2}$/.test(dataset.summary.statsSince)
    ? dataset.summary.statsSince : localDateAndHour(dataset.summary.statsSince).date;
  const lookbackStart = localDateDaysAgo(HEATMAP_LOOKBACK_DAYS, undefined, now);
  const heatmapStart = dateRange && comparisonStart < lookbackStart ? comparisonStart : lookbackStart;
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
  const normalize = (row: DailyUsageRow, index: number) => normalizeDailyRow(row, index, host);
  const allDailyUsage = selectedApiDays.map(normalize);
  const heatmapDailyUsage = heatmapApiDays.map(normalize);
  const heatmapDays = heatmapApiDays.map((row) => ({
    ...row,
    models: row.models ?? {},
    projects: row.projects,
  }));
  const dailyUsage = buildRecentSevenDays(allDailyUsage, today);
  const summary = aggregateDailyRows(allDailyUsage);
  const hourlyApiRows = dataset.hourlyRows ?? [];
  const todayHourlyUsage = dateRange?.fromTime ? buildRollingHourlyRows(dataset.window?.hourlyRows ?? [], dateRange) : buildFilledHourlyForDate(
    hourlyApiRows,
    rangeEnd,
    rangeEnd === today ? localHourNow(undefined, now) : 23,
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
    changes: host.buildMetricChanges(allDailyUsage),
    distributions: buildDistributions(
      rangeSummary.bySource,
      selectedModels,
      dataset.projectRows,
      summary,
    ),
    toolModelUsage: host.buildToolModelUsage(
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
export function projectUsageDay(
  data: DashboardData,
  date: string,
  now: Date,
  host: ProjectionHost,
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
    normalizeDailyRow(dayApi, data.heatmapDailyUsage.length, host);

  const { modelRows, projectRows } = projectDailyBreakdown(dayApi, data.modelRows);
  const today = localDateNow(undefined, now);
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
  const upToHour = date === today ? localHourNow(undefined, now) : undefined;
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
    changes: host.buildMetricChanges([dailyRow]),
    distributions: buildDistributions(
      sourceRows,
      modelRows,
      projectRows,
      summary,
    ),
    toolModelUsage: host.buildToolModelUsage(
      sourceRows,
      summary.totalTokens,
    ),
    projectModelUsage: buildProjectModelUsage(
      projectRows,
      summary.totalTokens,
    ),
  };
}

export function normalizeDailyRow(
  row: DailyUsageRow,
  index: number,
  host: ProjectionHost,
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
    const { inputRatio, cacheRatio } = host.legacyRatios(index);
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
    costUsd: row.costUsd,
    ...(row.unpricedTokens && row.unpricedTokens > 0 ? { unpricedTokens: row.unpricedTokens } : {}),
    durationMinutes: Math.round((hasRealBreakdown ? inputTokens + outputTokens : row.tokens) * host.minutesPerToken),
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
  today: string,
): DashboardDailyUsageRow[] {
  const byDate = new Map(rows.map((row) => [row.date, row]));
  const endDate = parseUtcDate(rows.at(-1)?.date ?? today);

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

export function aggregateDailyRows(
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
