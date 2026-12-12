import type { UsageReportRow } from 'quotern-core';
import { addLocalDays } from 'quotern-core/timezone';
import { buildUsageMetricTrendValues } from 'quotern-core/dashboard-trend';
import type { DashboardData } from './dashboard-model.ts';
import { emptyDashboardData } from './dashboard-mock-data.ts';
import type { SharePosterDetails } from '../components/SharePosterArtwork';
import { buildDashboardDataFromDataset, projectDashboardForDate } from './dashboard-data.ts';
import type { UsageDataset } from './api.ts';
import { localDateNow } from './stats-timezone.ts';
import { dateRangeDays, formatDashboardDateRange, type DashboardDateRange } from 'quotern-core/dashboard-range';
import { filterModelRowsBySources, filterTrendRowsBySources, normalizeSourceId, summarizeTrendRows } from './usage-filter.ts';
import { translate, type SupportedLocale } from 'quotern-i18n';

export interface ShareFilters {
  rangeDays: number;
  selectedDate: string | null;
  selectedSources: string[];
  dateRange?: DashboardDateRange | null;
}

export function buildShareDataFromDataset(
  dataset: UsageDataset,
  rangeDays: number,
  convert: (dataset: UsageDataset, rangeDays: number, dateRange?: DashboardDateRange | null) => DashboardData = buildDashboardDataFromDataset,
  dateRange?: DashboardDateRange | null,
): DashboardData {
  // The browser converter's demo fallback must never fabricate an export.
  return dataset.dailyRows.length > 0 ? convert(dataset, rangeDays, dateRange) : emptyDashboardData;
}

export const SHARE_RANGE_OPTIONS = [
  { days: 1, key: 'share.range.today' },
  { days: 7, key: 'share.range.last7' },
  { days: 30, key: 'share.range.last30' },
  { days: 90, key: 'share.range.last90' },
] as const;

export function shareRangeLabel(days: number, locale: SupportedLocale, range?: DashboardDateRange | null): string {
  if (range?.fromTime) return translate(locale, 'usage.range.last24Hours');
  if (range) return formatDashboardDateRange(range);
  const option = SHARE_RANGE_OPTIONS.find((item) => item.days === days);
  return option ? translate(locale, option.key) : '';
}

type DailyShareRow = Pick<UsageReportRow, 'key' | 'tokens' | 'inputTokens' | 'outputTokens' | 'knownCostUsd'>;

/** Daily report rows already have the selected sources and cost breakdown applied. */
function reportTrend(rows: readonly DailyShareRow[], range: DashboardDateRange) {
  const byDate = new Map(rows.map(row => [row.key, row]));
  return buildUsageMetricTrendValues(Array.from({ length: dateRangeDays(range) }, (_, index) => {
    const row = byDate.get(addLocalDays(range.start, index));
    return {
      totalTokens: row?.tokens ?? 0,
      inputTokens: row?.inputTokens ?? 0,
      outputTokens: row?.outputTokens ?? 0,
      costUsd: row?.knownCostUsd ?? 0,
    };
  }));
}

/** Reuse the dashboard's date projection and Agent accounting for every export. */
export function buildShareSnapshot(
  data: DashboardData, filters: ShareFilters, locale: SupportedLocale = 'zh-CN',
  dailyReport?: { rows: readonly DailyShareRow[]; range: DashboardDateRange; limited?: boolean },
) {
  const { rangeDays, selectedDate } = filters;
  const view = selectedDate ? projectDashboardForDate(data, selectedDate) : data;
  const sourceKeys = new Map(view.toolModelUsage.map((tool) => [normalizeSourceId(tool.source), tool.source]));
  const selectedSources = [...new Set(filters.selectedSources.map((source) => (
    sourceKeys.get(normalizeSourceId(source)) ?? normalizeSourceId(source)
  )))];
  const hourly = selectedDate != null || rangeDays === 1;
  const hourlyDate = selectedDate ?? (hourly ? filters.dateRange?.end ?? localDateNow() : undefined);
  const hourlyApiRows = !selectedDate && data.rollingRange ? data.rangeHourlyApiRows ?? [] : data.hourlyApiRows;
  const rows = filterTrendRowsBySources({
    dailyRows: view.rangeDailyUsage,
    hourlyRows: view.todayHourlyUsage,
    hourlyApiRows,
    rollingRange: !selectedDate ? data.rollingRange : null,
    hourlyDate,
    heatmapDays: !selectedDate && data.rollingRange ? data.rangeDailyApiRows ?? [] : data.heatmapDays,
    modelRows: view.modelRows,
    toolRows: view.toolModelUsage,
    selectedSources,
  });
  const summary = summarizeTrendRows({ ...rows, hourly });
  // A token share cannot reconstruct the daily input, output or cost of an Agent.
  let trend: SharePosterDetails['trend'];
  if (!dailyReport?.limited) {
    if (hourly) {
      if (!selectedSources.length || hourlyApiRows.length) trend = buildUsageMetricTrendValues(rows.hourlyRows);
    } else if (dailyReport) {
      trend = reportTrend(dailyReport.rows, dailyReport.range);
    } else if (!selectedSources.length) {
      const end = filters.dateRange?.end ?? localDateNow();
      const start = filters.dateRange?.start ?? addLocalDays(end, 1 - rangeDays);
      if (data.availableFromDate && data.availableFromDate <= start) {
        trend = reportTrend(rows.dailyRows.map(row => ({
          ...row, key: row.date, tokens: row.totalTokens, knownCostUsd: row.costUsd,
        })), { start, end });
      }
    }
  }
  const details: SharePosterDetails = {
    trend,
    sources: selectedSources.length > 0
      ? [...selectedSources]
      : view.toolModelUsage.filter((tool) => tool.tokens > 0).map((tool) => tool.source),
    models: filterModelRowsBySources(view.modelRows, selectedSources),
  };
  return {
    summary,
    details,
    rangeLabel: selectedDate ?? shareRangeLabel(rangeDays, locale, data.rollingRange ?? filters.dateRange),
    tools: view.toolModelUsage,
  };
}
