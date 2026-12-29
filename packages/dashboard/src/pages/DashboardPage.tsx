import type { DashboardMetricTrends } from '../lib/dashboard-model.ts';
import { startTransition, useEffect, useMemo, useRef, useState } from 'react';
import { Xmark } from '@gravity-ui/icons';
import { Button, Chip } from '@heroui/react';
import { useTranslation } from 'quotern-i18n/react';
import type { SupportedLocale } from 'quotern-i18n';
import {
  DASHBOARD_RANGE_DAYS,
  DashboardFilter,
  type DashboardRange,
} from '@/components/DashboardFilter';
import { DashboardLoadingSkeleton } from '../components/DashboardLoadingSkeleton';
import { DashboardOverviewCard } from '@/components/DashboardOverviewCard';
import { DashboardRangeSyncOverlay } from '@/components/DashboardRangeSyncOverlay';
import { UsageTrendExplorer } from '@/components/UsageTrendExplorer';
// 分时热力图：暂时注释，保留组件便于以后恢复
// import { HourlyActivityHeatmap } from '@/components/HourlyActivityHeatmap';
import { StatusBanner } from '../components/StatusBanner';
import { SubscriptionUsageGrid } from '@/components/SubscriptionUsageGrid';
import { SessionActivityPanel } from '@/components/SessionActivityPanel';
import { UsageInsightsPanel } from '../components/UsageInsightsPanel';
import { ProjectUsagePanel } from '@/components/ProjectUsagePanel';
import { ToolModelUsagePanel } from '@/components/ToolModelUsagePanel';
import { UsageDistributionCard } from '@/components/UsageDistributionCard';
import { ModelTokenShareCard } from '@/components/ModelTokenShareCard';
import { useDashboardData } from '@/hooks/useDashboardData';
import { useRollingDayRange } from '@/hooks/useRollingDayRange';
import { useCostExplanation } from '../hooks/useCostExplanation';
import { useSessionMetrics } from '../hooks/useSessionMetrics';
import { useSourceFilteredTrendRows } from '@/hooks/useSourceFilteredTrendRows';
import { useLocalStorage } from '@/hooks/useLocalStorage';
import { useShareSnapshot } from '@/hooks/ShareSnapshotContext';
import { isCliBackend } from '@/lib/api';
import { projectDashboardForDate } from '@/lib/dashboard-data';
import { scheduleAfterPaint } from '../lib/schedule-after-paint';
import { DATA_SYNCED_EVENT } from '@/lib/shell-events';
import { useDashboardNavigationScope } from '../components/DashboardNavigation';
import { getDashboardReturnState, rememberDashboardScroll, useDashboardReturnState } from '@/lib/dashboard-return-state';
import { localDateNow } from '@/lib/stats-timezone';
import { isDashboardDateRange } from '@/lib/dashboard-date-range';
import { dateRangeDays, formatDashboardDateRange, type DashboardDateRange } from 'quotern-core/dashboard-range';
import { dashboardReadingFeedback, EMPTY_USAGE_MESSAGE, usageErrorDescription, usageErrorTitle } from '@/lib/usage-error';
import {
  buildVisibleMetricTrends,
  buildToolModelDistributions,
  sourceInSet,
  filterHeatmapDaysBySources,
  filterModelRowsBySources,
  filterProjectRowsBySources,
  filterTrendRowsBySources,
  summarizeTrendRows,
} from '../lib/usage-filter';
import { applyProjectCosts, applyToolCosts } from '../lib/breakdown-costs';

/**
 * Tabs `range` updates immediately; data fetch waits until after paint so
 * selected background + label colors can commit without contending with I/O.
 */
function useDeferredDashboardRange(range: DashboardRange): DashboardRange {
  const [dataRange, setDataRange] = useState(range);

  useEffect(() => {
    if (dataRange === range) return;
    return scheduleAfterPaint(() => {
      startTransition(() => setDataRange(range));
    });
  }, [range, dataRange]);

  return dataRange;
}

const EMPTY_METRIC_TRENDS: DashboardMetricTrends = {
  inputTokens: null,
  outputTokens: null,
  totalTokens: null,
  totalCostUsd: null,
};

/** HeroUI dashboard backed by the same usage dataset as the root route. */
export function DashboardPage() {
  const { t, i18n } = useTranslation();
  const locale = (i18n.resolvedLanguage ?? 'zh-CN') as SupportedLocale;
  const [range, setRange] = useLocalStorage<DashboardRange>(
    'tud.dashboardRange',
    'last-7-days',
    (value): value is DashboardRange =>
      typeof value === 'string' && value in DASHBOARD_RANGE_DAYS,
  );
  const [selectedDate, setSelectedDate] = useState<string | null>(() => getDashboardReturnState()?.selectedDate ?? null);
  const [customRange, setCustomRange] = useLocalStorage<DashboardDateRange | null>(
    'tud.dashboardCustomRange', null,
    (value): value is DashboardDateRange | null => value === null || isDashboardDateRange(value),
  );
  const [selectedTools, setSelectedTools] = useState<string[]>(() => getDashboardReturnState()?.selectedTools ?? []);
  const { publishSnapshot } = useShareSnapshot();
  const dataRange = useDeferredDashboardRange(range);
  const rangeDays = customRange ? dateRangeDays(customRange) : DASHBOARD_RANGE_DAYS[dataRange];
  const rollingDay = useRollingDayRange(!customRange && (range === 'last-24-hours' || dataRange === 'last-24-hours'));
  const rollingRange = dataRange === 'last-24-hours' ? rollingDay : null;
  const queryRange = rollingRange ?? customRange;
  const navigationRange = range === 'last-24-hours' && !customRange ? rollingDay : customRange;
  const { data, error, hasReading, loading, refreshing, reload, source } =
    useDashboardData(rangeDays, selectedDate, queryRange);
  useDashboardReturnState(selectedDate, selectedTools, loading);
  useDashboardNavigationScope(customRange ? rangeDays : DASHBOARD_RANGE_DAYS[range], selectedDate, navigationRange, selectedTools, range);
  const { metrics: sessionMetrics, loading: sessionMetricsLoading, error: sessionMetricsError } = useSessionMetrics(rangeDays, selectedDate, queryRange, selectedTools, !loading && !refreshing);
  const costExplanation = useCostExplanation(rangeDays, selectedDate, queryRange, selectedTools, !loading && !refreshing && range === dataRange && source === 'api', data);
  const view = useMemo(
    () => (selectedDate ? projectDashboardForDate(data, selectedDate) : data),
    [data, selectedDate],
  );
  const dayScoped = selectedDate != null || Boolean(customRange && rangeDays === 1 && customRange.end !== localDateNow());
  const isHourly = dayScoped || rangeDays === 1;
  const maxHourlyHour = useMemo(
    () => (view.todayHourlyUsage.length > 0 ? Math.max(...view.todayHourlyUsage.map((row) => row.hour)) : undefined),
    [view.todayHourlyUsage],
  );
  const filteredTrend = useSourceFilteredTrendRows({
    days: rangeDays,
    selectedDate,
    dateRange: queryRange,
    sources: selectedTools,
    enabled: isCliBackend() && !loading && selectedTools.length > 0,
    availableFromDate: data.availableFromDate,
    availableFromTime: data.availableFromTime,
    maxHourlyHour,
    snapshot: data,
  });
  const shareRangeLabel = selectedDate
    ? formatFilterDayLabel(selectedDate, locale)
    : customRange ? formatDashboardDateRange(customRange)
      : range === 'today' ? t('usage.range.today')
        : range === 'last-24-hours' ? t('usage.range.last24Hours')
        : t('usage.range.lastDays', { count: DASHBOARD_RANGE_DAYS[range] });
  const showProjectDistribution = isCliBackend();

  useEffect(() => {
    const onSynced = () => {
      void reload();
    };
    window.addEventListener(DATA_SYNCED_EVENT, onSynced);
    return () => window.removeEventListener(DATA_SYNCED_EVENT, onSynced);
  }, [reload]);

  const handleRangeChange = (next: DashboardRange) => {
    if (next === range && !customRange && !selectedDate) return;
    setCustomRange(null);
    setSelectedDate(null);
    setRange(next);
  };

  const requireCostEvidence = source === 'api' && isCliBackend();
  const visibleToolRows = useMemo(
    () => {
      const selected = new Set(selectedTools);
      const rows = selected.size ? view.toolModelUsage.filter(row => sourceInSet(row.source, selected)) : view.toolModelUsage;
      return requireCostEvidence ? applyToolCosts(rows, costExplanation.report?.summary.costExplanation.entries) : rows;
    },
    [selectedTools, view.toolModelUsage, costExplanation.report, requireCostEvidence],
  );
  const visibleDistributions = useMemo(
    () => buildToolModelDistributions(visibleToolRows),
    [visibleToolRows],
  );
  const requireExactFilteredTrend = isCliBackend() && selectedTools.length > 0;
  const unfilteredTrendRows = useMemo(
    () =>
      filterTrendRowsBySources({
        dailyRows: view.rangeDailyUsage,
        hourlyRows: view.todayHourlyUsage,
        hourlyApiRows: rollingRange && !selectedDate ? data.rangeHourlyApiRows ?? [] : data.hourlyApiRows,
        rollingRange: !selectedDate ? rollingRange : null,
        hourlyDate: selectedDate ?? (isHourly ? customRange?.end ?? localDateNow() : undefined),
        heatmapDays: rollingRange && !selectedDate ? data.rangeDailyApiRows ?? [] : data.heatmapDays,
        modelRows: view.modelRows,
        toolRows: view.toolModelUsage,
        selectedSources: isCliBackend() ? [] : selectedTools,
      }),
    [
      data.heatmapDays,
      data.hourlyApiRows,
      isHourly,
      selectedDate,
      selectedTools,
      customRange,
      rollingRange,
      data.rangeHourlyApiRows,
      data.rangeDailyApiRows,
      view.modelRows,
      view.rangeDailyUsage,
      view.todayHourlyUsage,
      view.toolModelUsage,
    ],
  );
  const visibleTrendRows = useMemo(
    () => (requireExactFilteredTrend
      ? (filteredTrend.data
        ? { dailyRows: filteredTrend.data.dailyRows, hourlyRows: filteredTrend.data.hourlyRows }
        : { dailyRows: [], hourlyRows: [] })
      : unfilteredTrendRows),
    [filteredTrend.data, requireExactFilteredTrend, unfilteredTrendRows],
  );
  const metricTrendRows = isHourly
    ? visibleTrendRows.hourlyRows
    : visibleTrendRows.dailyRows;
  const metricTrendPeriodLabel = isHourly
    ? rollingRange && !selectedDate ? t('usage.range.last24Hours') : dayScoped
      ? t('usage.range.dayHours')
      : t('usage.range.todayHours')
    : customRange ? formatDashboardDateRange(customRange) : t('usage.range.lastDaysShort', { count: rangeDays });
  const visibleProjectRows = useMemo(
    () => {
      const rows = filterProjectRowsBySources(view.projectModelUsage, selectedTools);
      return requireCostEvidence ? applyProjectCosts(rows, costExplanation.report?.breakdowns?.projects) : rows;
    },
    [selectedTools, view.projectModelUsage, costExplanation.report, requireCostEvidence],
  );
  const visibleSummary = useMemo(
    () =>
      summarizeTrendRows({
        dailyRows: visibleTrendRows.dailyRows,
        hourlyRows: visibleTrendRows.hourlyRows,
        hourly: isHourly,
      }),
    [isHourly, visibleTrendRows],
  );
  const unfilteredMetricTrends = useMemo(
    () =>
      buildVisibleMetricTrends({
        currentDailyRows: visibleTrendRows.dailyRows,
        currentHourlyRows: visibleTrendRows.hourlyRows,
        heatmapDailyRows: data.heatmapDailyUsage,
        heatmapDays: data.heatmapDays,
        hourlyApiRows: data.hourlyApiRows,
        modelRows: data.modelRows,
        toolRows: view.toolModelUsage,
        selectedSources: selectedTools,
        rangeDays: dayScoped ? 1 : rangeDays,
        hourly: isHourly,
        currentDate: selectedDate ?? customRange?.end ?? localDateNow(),
        availableFromDate: data.availableFromDate,
        rollingRange: !selectedDate ? rollingRange : null,
        previousHourlyApiRows: data.previousHourlyApiRows,
        availableFromTime: data.availableFromTime,
      }),
    [
      data.heatmapDailyUsage,
      data.availableFromDate,
      data.previousHourlyApiRows,
      data.availableFromTime,
      rollingRange,
      data.heatmapDays,
      data.hourlyApiRows,
      data.modelRows,
      dayScoped,
      isHourly,
      rangeDays,
      selectedDate,
      customRange,
      selectedTools,
      view.toolModelUsage,
      visibleTrendRows,
    ],
  );
  const visibleMetricTrends = requireExactFilteredTrend
    ? (filteredTrend.data?.metricTrends ?? EMPTY_METRIC_TRENDS)
    : unfilteredMetricTrends;
  const feedback = dashboardReadingFeedback({ error, hasReading, reload }, requireExactFilteredTrend ? filteredTrend : null);
  const effectiveError = feedback.message;
  const effectiveRefreshing = refreshing || (requireExactFilteredTrend && filteredTrend.loading);
  const lastCostReport = useRef(costExplanation.report);
  if (range === dataRange && !effectiveRefreshing && !costExplanation.loading) {
    lastCostReport.current = costExplanation.report;
  }
  const visibleInsightsReport = range === dataRange && !effectiveRefreshing && !costExplanation.loading
    ? costExplanation.report
    : lastCostReport.current;
  const visibleHeatmapDays = useMemo(
    () =>
      filterHeatmapDaysBySources(
        data.heatmapDays,
        selectedTools,
        data.modelRows,
      ),
    [data.heatmapDays, data.modelRows, selectedTools],
  );
  const visibleModelRows = useMemo(
    () => filterModelRowsBySources(data.modelRows, selectedTools),
    [data.modelRows, selectedTools],
  );

  useEffect(() => {
    publishSnapshot({
      data,
      filters: { rangeDays, selectedDate, selectedSources: selectedTools, dateRange: queryRange },
      loading: loading || effectiveRefreshing || range !== dataRange,
      error: effectiveError,
      details: {
        sources: selectedTools.length > 0
          ? selectedTools
          : view.toolModelUsage.filter((row) => row.tokens > 0).map((row) => row.source),
        models: filterModelRowsBySources(view.modelRows, selectedTools),
      },
      rangeLabel: shareRangeLabel,
      summary: visibleSummary,
    });
  }, [
    data,
    dataRange,
    range,
    rangeDays,
    queryRange,
    effectiveError,
    loading,
    publishSnapshot,
    effectiveRefreshing,
    shareRangeLabel,
    visibleSummary,
    view.modelRows,
    view.toolModelUsage,
    selectedTools,
    selectedDate,
    isHourly,
  ]);
  const handleSelectDate = (date: string) => {
    setSelectedDate((current) => (current === date ? null : date));
  };

  return (
    <div
      aria-busy={loading || effectiveRefreshing}
      className="dashboard-page flex w-full min-w-0 flex-col"
      onClickCapture={(event) => {
        const href = (event.target as Element).closest('a[href]')?.getAttribute('href');
        if (href && /\/(pricing|achievements|sessions|performance|tasks|subscriptions)(?:[?#]|$)/.test(href)) rememberDashboardScroll(selectedDate, selectedTools);
      }}
    >
      <DashboardFilter
        customRange={customRange}
        onCustomRangeChange={(next) => { setSelectedDate(null); setCustomRange(next); }}
        selectedTools={selectedTools}
        tools={view.toolModelUsage}
        value={range}
        onChange={handleRangeChange}
        onToolsChange={setSelectedTools}
      />

      {selectedDate && (
        <div className="mb-4">
          <Chip className="gap-1.5" size="sm" variant="soft">
            <Chip.Label>{t('usage.page.filteredDate', { date: formatFilterDayLabel(selectedDate, locale) })}</Chip.Label>
            <Button
              aria-label={t('usage.page.clearDate')}
              className="h-5 min-w-0 gap-0.5 px-1.5 text-xs"
              size="sm"
              variant="ghost"
              onPress={() => setSelectedDate(null)}
            >
              <Xmark className="size-3.5" />
              {t('usage.page.clear')}
            </Button>
          </Chip>
        </div>
      )}

      {source === 'api' && effectiveError && !loading && (
        <div className="mb-4">
          <StatusBanner description={usageErrorDescription(effectiveError, locale)} title={usageErrorTitle(effectiveError, locale)} tone={effectiveError === EMPTY_USAGE_MESSAGE ? 'info' : 'warn'} />
          {effectiveError !== EMPTY_USAGE_MESSAGE && <div className="mt-2 flex items-center gap-2">
            {feedback.stale && <span className="text-xs text-muted">{t('usage.activity.staleReading')}</span>}
            <Button size="sm" variant="secondary" onPress={feedback.retry}>{t('usage.detail.retry')}</Button>
          </div>}
        </div>
      )}

      {loading ? (
        <div className="relative min-h-48">
          <span className="sr-only" role="status">{t('usage.page.loading')}</span>
          <DashboardLoadingSkeleton />
        </div>
      ) : (
        <div className="relative min-h-48">
          <DashboardRangeSyncOverlay visible={effectiveRefreshing} />
          <DashboardOverviewCard
            belowMetrics={isDemoMode() ? undefined : <SubscriptionUsageGrid className="mt-4 grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4" />}
            costReport={costExplanation.report}
            costExplanationLoading={costExplanation.loading}
            costExplanationError={costExplanation.error}
            filteredMetricsLoading={requireExactFilteredTrend && filteredTrend.loading && !filteredTrend.data}
            filteredMetricsError={feedback.metricsUnavailable}
            heatmapDays={visibleHeatmapDays}
            metricTrendPeriodLabel={metricTrendPeriodLabel}
            metricTrendRows={metricTrendRows}
            metricTrends={visibleMetricTrends}
            modelRows={visibleModelRows}
            onSelectDate={handleSelectDate}
            selectedDate={selectedDate}
            showLocalMetrics={isCliBackend()}
            summary={visibleSummary}
            sessionMetrics={sessionMetrics}
            sessionMetricsLoading={sessionMetricsLoading}
            sessionMetricsError={sessionMetricsError}
          />
          {visibleInsightsReport && (
            <UsageInsightsPanel
              report={visibleInsightsReport}
              stale={!costExplanation.report || range !== dataRange || effectiveRefreshing || costExplanation.loading}
            />
          )}
          <SessionActivityPanel preset={dataRange} days={rangeDays} selectedDate={selectedDate} dateRange={queryRange} sources={selectedTools} enabled={!loading && !refreshing} />

          <section
            aria-label={t('usage.page.charts')}
            className="mt-4 grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2"
          >
            <UsageTrendExplorer days={rangeDays} selectedDate={selectedDate} dateRange={queryRange} sources={selectedTools} enabled={!loading && !refreshing} dailyRows={visibleTrendRows.dailyRows} dayScoped={dayScoped} hourly={isHourly} hourlyRows={visibleTrendRows.hourlyRows} rangeLabel={customRange ? formatDashboardDateRange(customRange) : undefined} />
            {/* 分时活跃热力图：按天热力图已并入概览大卡片，此处注释便于以后恢复
            <HourlyActivityHeatmap rows={data.hourlyUsage} />
            */}
            <ToolModelUsagePanel rows={visibleToolRows} />
            {showProjectDistribution && (
              <ProjectUsagePanel rows={visibleProjectRows} />
            )}
            {/* 终端分布：暂无真实 API，先隐藏 mock 占位
            <UsageDistributionCard
              rows={distributions.terminals}
              title="终端分布"
            />
            */}
            <UsageDistributionCard
              rows={visibleDistributions.tools}
              title={t('usage.page.agentDistribution')}
            />
            <ModelTokenShareCard rows={visibleDistributions.models} />
          </section>
        </div>
      )}
    </div>
  );
}

/** `YYYY-MM-DD` → `X月X日` (UTC calendar parts, same as heatmap cells). */
function formatFilterDayLabel(date: string, locale: SupportedLocale): string {
  return new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', timeZone: 'UTC' }).format(
    new Date(`${date.slice(0, 10)}T00:00:00Z`),
  );
}
import { isDemoMode } from '../lib/demo-runtime';
