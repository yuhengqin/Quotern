import type { DailyUsageRow, HourlyUsageRow, ModelBreakdownRow } from 'quotern-core';
import type { DashboardDateRange } from 'quotern-core/dashboard-range';
import type { LocalUsageMetrics } from 'quotern-core/local-metrics';
import type { DashboardHourlyUsageRow } from './dashboard-hourly.ts';

export type DashboardChartMetric = 'tokens' | 'cost' | 'duration';

export type DashboardDistributionMetric = Exclude<
  DashboardChartMetric,
  'duration'
>;

export interface DashboardDailyUsageRow {
  day: DashboardHourlyUsageRow['day'];
  date: string;
  dateLabel: string;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  unpricedTokens?: number;
  durationMinutes: number;
  /** From API `localMetrics.requestCount`; null when incomplete. */
  requestCount?: number | null;
  /** Sum of known request evidence even when the total is incomplete. */
  knownRequestCount?: number;
}

export interface DashboardUsageSummary {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  totalTokens: number;
  totalCostUsd: number;
  totalDurationMinutes: number;
  /** Aggregated local request count; null when any part is incomplete. */
  requestCount?: number | null;
  /** Sum of known request evidence even when the total is incomplete. */
  knownRequestCount?: number;
}

export interface DashboardMetricChanges {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  totalCostUsd: number;
}

export interface DashboardMetricTrend {
  changePct: number;
  changeValue: number;
}

export interface DashboardMetricTrends {
  inputTokens: DashboardMetricTrend | null;
  outputTokens: DashboardMetricTrend | null;
  totalTokens: DashboardMetricTrend | null;
  totalCostUsd: DashboardMetricTrend | null;
}

export interface DashboardDistributionRow {
  localMetrics?: LocalUsageMetrics;
  id: string;
  label: string;
  color: string;
  tokens: number;
  costUsd: number;
  unpricedTokens?: number;
  durationMinutes: number;
}

export interface DashboardDistributions {
  terminals: DashboardDistributionRow[];
  tools: DashboardDistributionRow[];
  models: DashboardDistributionRow[];
  projects: DashboardDistributionRow[];
}

export interface DashboardModelUsageRow {
  localMetrics?: LocalUsageMetrics;
  model: string;
  tokens: number;
  costUsd: number;
  unpricedTokens?: number;
  /** Share of the parent tool's Token usage. */
  pct: number;
}

export interface DashboardProjectModelUsageRow {
  model: string;
  source: string;
  tokens: number;
  costUsd: number;
  unpricedTokens?: number;
  /** Share of the parent project's Token usage. */
  pct: number;
}

export interface DashboardToolUsageRow {
  localMetrics?: LocalUsageMetrics;
  source: string;
  tokens: number;
  costUsd: number;
  unpricedTokens?: number;
  /** Share of the Dashboard's total Token usage. */
  pct: number;
  models: DashboardModelUsageRow[];
}

export interface DashboardProjectUsageRow {
  project: string;
  label: string;
  tokens: number;
  costUsd: number;
  unpricedTokens?: number;
  /** Share of the Dashboard's total Token usage. */
  pct: number;
  models: DashboardProjectModelUsageRow[];
}

export interface DashboardToolUsageInput {
  localMetrics?: LocalUsageMetrics;
  source: string;
  tokens: number;
  costUsd: number;
  models: Array<{
    localMetrics?: LocalUsageMetrics;
    model: string;
    tokens: number;
    costUsd: number;
  }>;
}

/** View data available in both the browser dashboard and the desktop renderer. */
export interface DashboardData {
  rollingRange?: DashboardDateRange;
  rangeDailyApiRows?: DailyUsageRow[];
  availableFromTime?: string;
  rangeHourlyApiRows?: HourlyUsageRow[];
  previousHourlyApiRows?: HourlyUsageRow[];
  /** Earliest calendar date covered by collection, for complete comparisons. */
  availableFromDate?: string;
  hourlyUsage: DashboardHourlyUsageRow[];
  /** Selected range daily rows (multi-day token curve). */
  rangeDailyUsage: DashboardDailyUsageRow[];
  /** Longer daily history for ActivityHeatmap (up to HEATMAP_LOOKBACK_DAYS). */
  heatmapDailyUsage: DashboardDailyUsageRow[];
  /**
   * API-shaped daily rows for ActivityHeatmap (keeps per-day `models`
   * so hover can show Agent / model breakdown).
   */
  heatmapDays: DailyUsageRow[];
  /** Model totals for mapping model → Agent source in heatmap tooltips. */
  modelRows: ModelBreakdownRow[];
  /**
   * Raw API hourly rows (Asia/Shanghai date+hour) for date-scoped projection.
   * Sparse — only hours with usage.
   */
  hourlyApiRows: HourlyUsageRow[];
  /** Last day split into hour buckets (today token curve). */
  todayHourlyUsage: DashboardHourlyUsageRow[];
  /** Always recent 7 days for DailyUsageTrendCard. */
  dailyUsage: DashboardDailyUsageRow[];
  summary: DashboardUsageSummary;
  changes: DashboardMetricChanges;
  distributions: DashboardDistributions;
  toolModelUsage: DashboardToolUsageRow[];
  projectModelUsage: DashboardProjectUsageRow[];
}

export interface DashboardDataWithTrends extends DashboardData {
  /** Calendar comparison against the preceding period. */
  metricTrends: DashboardMetricTrends;
}
