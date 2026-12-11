import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { formatDistanceToNow } from 'date-fns';
import { enUS, ja, ko, zhCN } from 'date-fns/locale';
import { normalizeLocale, translate, type SupportedLocale } from 'quotern-i18n';
import { useTranslation } from 'quotern-i18n/react';
import { Button, Card, Chip, ProgressBar, Skeleton, Tabs } from '@heroui/react';
import { Check } from '@gravity-ui/icons';
import { ChevronRight, Pencil } from 'lucide-react';
import { buildUsageMetricTrendValues } from 'quotern-core/dashboard-trend';
import { AgentActivityList } from '../../../../../packages/dashboard/src/components/AgentActivityPanel';
import { AnimatedDisclosure } from '../../../../../packages/dashboard/src/components/AnimatedDisclosure';
import { TRAY_OVERVIEW_MODULES, type TrayOverviewVisibility } from '../../../../../packages/dashboard/src/lib/tray-overview-preferences';
import { useSourceFilteredTrendRows } from '../../../../../packages/dashboard/src/hooks/useSourceFilteredTrendRows';
import {
  DASHBOARD_RANGE_DAYS,
  ToolChannelSelect,
  type DashboardRange,
} from '@/components/DashboardFilter';
import { DashboardRangeSyncOverlay } from '@/components/DashboardRangeSyncOverlay';
import { DailyUsageTrendCard } from '@/components/DailyUsageTrendCard';
import { SubscriptionUsageGrid } from '@/components/SubscriptionUsageGrid';
import { ThemeToggle } from '@/components/ThemeToggle';
import { Tooltip } from '@/components/Tooltip';
import { useCostExplanation } from '../../../../../packages/dashboard/src/hooks/useCostExplanation';
import { useDashboardData } from '@/hooks/useDashboardData';
import { useLocalStorage } from '@/hooks/useLocalStorage';
import { useTrayOverviewVisibility } from '@/hooks/useTrayOverviewVisibility';
import { fetchSyncStatus } from '@/lib/api';
import { formatTokens, formatUsd } from '../../../../../packages/dashboard/src/lib/format';
import { scheduleAfterPaint } from '../../../../../packages/dashboard/src/lib/schedule-after-paint';
import { DATA_SYNCED_EVENT } from '@/lib/shell-events';
import { localDateNow } from '@/lib/stats-timezone';
import { dashboardReadingFeedback, EMPTY_USAGE_MESSAGE, usageErrorDescription } from '@/lib/usage-error';
import { sourceColor, sourceLabel } from '../../../../../packages/dashboard/src/lib/tokens';
import {
  buildVisibleMetricTrends,
  filterTrendRowsBySources,
  summarizeTrendRows,
} from '../../../../../packages/dashboard/src/lib/usage-filter';
import {
  TRAY_PANEL_WIDTH,
  TRAY_PANEL_MIN_HEIGHT,
  TRAY_PANEL_MAX_HEIGHT,
  TRAY_PANEL_GUTTER,
} from '../../shared/tray-popover-layout';
import './TrayPopoverView.css';

const DEFAULT_TRAY_RANGE: DashboardRange = 'last-7-days';
const TRAY_RANGES = new Set<DashboardRange>(['today', 'last-7-days', 'last-30-days', 'last-90-days']);

const POPOVER_SHELL_STYLE = {
  '--tray-panel-width': `${TRAY_PANEL_WIDTH}px`,
  '--tray-panel-max-height': `${TRAY_PANEL_MAX_HEIGHT}px`,
  '--tray-panel-gutter': `${TRAY_PANEL_GUTTER}px`,
} as CSSProperties;

/** Tabs update immediately; data fetch waits until after paint. */
function useDeferredDashboardRange(range: DashboardRange): DashboardRange {
  const [dataRange, setDataRange] = useState(range);

  useEffect(() => {
    if (dataRange === range) return;
    return scheduleAfterPaint(() => {
      setDataRange(range);
    });
  }, [range, dataRange]);

  return dataRange;
}

/** Dedicated React surface loaded inside the native tray popover window. */
export function TrayPopoverView() {
  const { t, i18n } = useTranslation();
  const locale = normalizeLocale(i18n.resolvedLanguage);
  const [range, setRange] = useLocalStorage<DashboardRange>(
    'quotern:tray-range',
    DEFAULT_TRAY_RANGE,
    (value): value is DashboardRange =>
      typeof value === 'string' && TRAY_RANGES.has(value as DashboardRange),
  );
  const dataRange = useDeferredDashboardRange(range);
  const rangeDays = DASHBOARD_RANGE_DAYS[dataRange];
  const { visibility, setEnabled, reset, saveFailed } = useTrayOverviewVisibility();
  const [customizing, setCustomizing] = useState(false);
  const customizationId = useId();
  const hasUsage = Object.entries(visibility).some(
    ([id, enabled]) => id !== 'subscriptions' && id !== 'activity' && enabled,
  );
  const { data, error, hasReading, loading, refreshing, reload } = useDashboardData(
    rangeDays,
    null,
    null,
    { enabled: hasUsage },
  );
  const {
    distributions,
    rangeDailyUsage,
    todayHourlyUsage,
    toolModelUsage,
  } = data;
  const headerRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLElement>(null);
  const lastSentHeight = useRef(0);
  const [syncStatus, setSyncStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const syncRequest = useRef(0);
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [dialogOpen, setDialogOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [selectedTools, setSelectedTools] = useState<string[]>([]);
  const [, setUnitRevision] = useState(0);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === 'quotern-token-unit-mode') {
        setUnitRevision((value) => value + 1);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  useEffect(() => {
    const openDialogs = new Set<string>();
    const onDialog = (event: Event) => {
      const detail = (event as CustomEvent<{ id: string; open: boolean }>).detail;
      if (detail.open) openDialogs.add(detail.id); else openDialogs.delete(detail.id);
      const open = openDialogs.size > 0;
      setDialogOpen(open); void window.tud.setQuotaDialogOpen?.(open).catch(() => {});
    };
    window.addEventListener('quotern:quota-dialog', onDialog);
    return () => { window.removeEventListener('quotern:quota-dialog', onDialog); void window.tud.setQuotaDialogOpen?.(false).catch(() => {}); };
  }, []);

  const reloadSyncStatus = useCallback(async () => {
    const requestId = ++syncRequest.current;
    try {
      const status = await fetchSyncStatus();
      if (requestId !== syncRequest.current) return;
      if (status.lastSyncAt !== null && !Number.isFinite(Date.parse(status.lastSyncAt))) {
        setSyncStatus('error');
      } else {
        setLastSyncAt(status.lastSyncAt);
        setSyncStatus('ready');
      }
    } catch {
      if (requestId !== syncRequest.current) return;
      setSyncStatus('error');
    }
    setNow(Date.now());
  }, []);

  useEffect(() => {
    void reloadSyncStatus();
    let timer = 0;
    const onSynced = () => {
      if (document.visibilityState === 'hidden') return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (hasUsage) void reload();
        void reloadSyncStatus();
      }, 250);
    };
    // Refresh sync status on mount (including rebuild after idle destroy) and focus.
    const onFocus = () => { void reloadSyncStatus(); };
    window.addEventListener(DATA_SYNCED_EVENT, onSynced);
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener(DATA_SYNCED_EVENT, onSynced);
      window.removeEventListener('focus', onFocus);
    };
  }, [hasUsage, reload, reloadSyncStatus]);

  useEffect(() => {
    const tick = () => {
      setNow(Date.now());
      if (document.visibilityState !== 'hidden') {
        void reloadSyncStatus();
      }
    };
    const timer = window.setInterval(tick, 5 * 60_000);
    return () => window.clearInterval(timer);
  }, [reloadSyncStatus]);

  const availableTools = useMemo(
    () => toolModelUsage.filter((row) => row.tokens > 0),
    [toolModelUsage],
  );

  const maxHourlyHour = useMemo(
    () => (todayHourlyUsage.length > 0 ? Math.max(...todayHourlyUsage.map((row) => row.hour)) : undefined),
    [todayHourlyUsage],
  );
  const filteredTrend = useSourceFilteredTrendRows({
    days: rangeDays,
    selectedDate: null,
    dateRange: null,
    sources: selectedTools,
    enabled: hasUsage && !loading && selectedTools.length > 0,
    availableFromDate: data.availableFromDate,
    availableFromTime: data.availableFromTime,
    maxHourlyHour,
    snapshot: data,
  });
  const costExplanation = useCostExplanation(
    rangeDays,
    null,
    null,
    selectedTools,
    hasUsage && visibility.cost && !loading && !refreshing && range === dataRange,
    data,
  );

  const unfilteredTrendRows = useMemo(
    () =>
      filterTrendRowsBySources({
        dailyRows: rangeDailyUsage,
        hourlyRows: todayHourlyUsage,
        hourlyApiRows: data.hourlyApiRows,
        hourlyDate: dataRange === 'today' ? localDateNow() : undefined,
        heatmapDays: data.heatmapDays,
        modelRows: data.modelRows,
        toolRows: toolModelUsage,
        selectedSources: [],
      }),
    [
      data.heatmapDays,
      data.hourlyApiRows,
      data.modelRows,
      dataRange,
      rangeDailyUsage,
      todayHourlyUsage,
      toolModelUsage,
    ],
  );

  const visibleTrendRows = useMemo(
    () => (selectedTools.length > 0 && filteredTrend.data
      ? { dailyRows: filteredTrend.data.dailyRows, hourlyRows: filteredTrend.data.hourlyRows }
      : unfilteredTrendRows),
    [filteredTrend.data, selectedTools.length, unfilteredTrendRows],
  );

  const visibleSummary = useMemo(
    () =>
      summarizeTrendRows({
        dailyRows: visibleTrendRows.dailyRows,
        hourlyRows: visibleTrendRows.hourlyRows,
        hourly: dataRange === 'today',
      }),
    [dataRange, visibleTrendRows],
  );

  const unfilteredMetricTrends = useMemo(
    () =>
      buildVisibleMetricTrends({
        currentDailyRows: unfilteredTrendRows.dailyRows,
        currentHourlyRows: unfilteredTrendRows.hourlyRows,
        heatmapDailyRows: data.heatmapDailyUsage,
        heatmapDays: data.heatmapDays,
        hourlyApiRows: data.hourlyApiRows,
        modelRows: data.modelRows,
        toolRows: toolModelUsage,
        selectedSources: [],
        rangeDays,
        hourly: dataRange === 'today',
        currentDate: localDateNow(),
        availableFromDate: data.availableFromDate,
      }),
    [
      data.availableFromDate,
      data.heatmapDailyUsage,
      data.heatmapDays,
      data.hourlyApiRows,
      data.modelRows,
      dataRange,
      rangeDays,
      toolModelUsage,
      unfilteredTrendRows,
    ],
  );

  const trendCost = selectedTools.length > 0 ? (filteredTrend.data?.cost ?? null) : null;
  const reportSummary = costExplanation.report?.summary ?? null;
  const costLoading = !trendCost && !reportSummary && costExplanation.loading && !costExplanation.error;
  const costUnavailable = !trendCost && !reportSummary && Boolean(costExplanation.error);
  const costUnknown = trendCost
    ? (trendCost.tokens > 0 && (trendCost.unpricedTokens >= trendCost.tokens || (trendCost.costUsd === null && trendCost.knownCostUsd === 0)))
    : Boolean(reportSummary && reportSummary.tokens > 0 && reportSummary.costExplanation.unpricedTokens >= reportSummary.tokens);
  const costHasUnpriced = trendCost
    ? (trendCost.unpricedTokens > 0 || (trendCost.tokens > 0 && trendCost.costUsd === null))
    : Boolean(reportSummary && reportSummary.costExplanation.unpricedTokens > 0);
  const costValue = trendCost
    ? trendCost.knownCostUsd
    : (reportSummary?.knownCostUsd ?? visibleSummary.totalCostUsd);
  const showCostTrend = !costLoading && !costUnavailable && !costUnknown && !costHasUnpriced;

  const visibleMetricTrends = selectedTools.length > 0 && filteredTrend.data
    ? filteredTrend.data.metricTrends
    : unfilteredMetricTrends;
  const effectiveLoading = hasUsage && (loading || (selectedTools.length > 0 && filteredTrend.loading && !filteredTrend.data));
  const effectiveRefreshing = hasUsage && (refreshing || (selectedTools.length > 0 && filteredTrend.loading));
  const feedback = dashboardReadingFeedback({ error, hasReading, reload }, hasUsage && selectedTools.length > 0 ? filteredTrend : null);
  const effectiveError = feedback.message;

  /** Keep the native tray window fitted to the rendered header and content. */
  useEffect(() => {
    const contentEl = contentRef.current;
    if (!contentEl) return;

    const measure = () => {
      const header = headerRef.current?.offsetHeight ?? 0;
      const footer = footerRef.current?.offsetHeight ?? 0;
      const content = Math.max(contentEl.offsetHeight, contentEl.scrollHeight);
      const natural = dialogOpen ? TRAY_PANEL_MAX_HEIGHT : header + content + footer;
      const clamped = Math.ceil(
        Math.min(Math.max(natural, TRAY_PANEL_MIN_HEIGHT), TRAY_PANEL_MAX_HEIGHT)
          + TRAY_PANEL_GUTTER * 2,
      );
      if (clamped === lastSentHeight.current) return;
      lastSentHeight.current = clamped;
      window.tud?.resizeTrayPopover?.(clamped);
    };

    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(measure);
      });
    };

    const resizeObserver = new ResizeObserver(schedule);
    resizeObserver.observe(contentEl);
    if (headerRef.current) resizeObserver.observe(headerRef.current);
    if (footerRef.current) resizeObserver.observe(footerRef.current);
    schedule();

    return () => {
      cancelAnimationFrame(frame);
      resizeObserver.disconnect();
    };
  }, [customizing, effectiveLoading, effectiveError, visibility, dialogOpen, activityOpen]);

  const metrics = useMemo(
    () => {
      const trendRows = dataRange === 'today'
        ? visibleTrendRows.hourlyRows
        : visibleTrendRows.dailyRows;
      const trendValues = buildUsageMetricTrendValues(trendRows);
      const trendPeriodLabel =
        dataRange === 'today'
          ? t('usage.range.todayHours')
          : t('usage.range.lastDaysShort', { count: rangeDays });
      const formatTokenMetric = (value: number) => formatTokens(value, undefined, locale);
      const formatExactTokenMetric = (value: number) =>
        Number.isFinite(value) ? Math.round(value).toLocaleString(locale) : '0';
      const formatUsdMetric = (value: number) => formatUsd(value, locale, { lowerBound: costHasUnpriced });

      const costLabel = t(costHasUnpriced && !costUnknown ? 'usage.explorer.knownSubtotal' : 'usage.common.estimatedCost');
      const totalLabel = t('usage.common.totalTokens');
      const inputLabel = t('usage.common.inputTokens');
      const outputLabel = t('usage.common.outputTokens');

      return [
        {
          id: 'cost' as const,
          label: costLabel,
          value: costValue,
          trend: showCostTrend ? visibleMetricTrends.totalCostUsd : null,
          badge: !costLoading && !costUnavailable && !costUnknown && costHasUnpriced
            ? t('usage.overview.unpriced')
            : null,
          ariaLabel: !costLoading && !costUnavailable && !costUnknown && costHasUnpriced
            ? `${costLabel} ${formatUsdMetric(costValue)} · ${t('usage.overview.unpriced')}`
            : undefined,
          trendDisplay: 'percent' as const,
          format: formatUsdMetric,
          exactFormat: formatUsdMetric,
          trendValues: showCostTrend ? trendValues.costUsd : [],
          trendLabel: t('desktop.tray.trendMetricLabel', { period: trendPeriodLabel, metric: costLabel }),
        },
        {
          id: 'totalTokens' as const,
          label: totalLabel,
          value: visibleSummary.totalTokens,
          trend: visibleMetricTrends.totalTokens,
          badge: null as string | null,
          ariaLabel: undefined as string | undefined,
          trendDisplay: 'percent' as const,
          format: formatTokenMetric,
          exactFormat: formatExactTokenMetric,
          trendValues: trendValues.totalTokens,
          trendLabel: t('desktop.tray.trendMetricLabel', { period: trendPeriodLabel, metric: totalLabel }),
        },
        {
          id: 'inputTokens' as const,
          label: inputLabel,
          value: visibleSummary.inputTokens,
          trend: visibleMetricTrends.inputTokens,
          badge: null as string | null,
          ariaLabel: undefined as string | undefined,
          trendDisplay: 'tokens' as const,
          format: formatTokenMetric,
          exactFormat: formatExactTokenMetric,
          trendValues: trendValues.inputTokens,
          trendLabel: t('desktop.tray.trendMetricLabel', { period: trendPeriodLabel, metric: inputLabel }),
        },
        {
          id: 'outputTokens' as const,
          label: outputLabel,
          value: visibleSummary.outputTokens,
          trend: visibleMetricTrends.outputTokens,
          badge: null as string | null,
          ariaLabel: undefined as string | undefined,
          trendDisplay: 'tokens' as const,
          format: formatTokenMetric,
          exactFormat: formatExactTokenMetric,
          trendValues: trendValues.outputTokens,
          trendLabel: t('desktop.tray.trendMetricLabel', { period: trendPeriodLabel, metric: outputLabel }),
        },
      ] as const;
    },
    [
      costHasUnpriced,
      costLoading,
      costUnavailable,
      costUnknown,
      costValue,
      dataRange,
      locale,
      rangeDays,
      showCostTrend,
      t,
      visibleMetricTrends,
      visibleSummary,
      visibleTrendRows,
    ],
  );

  const topTools = useMemo(
    () => availableTools
      .filter(
        (tool) =>
          selectedTools.length === 0 || selectedTools.includes(tool.source),
      )
      .slice(0, 3)
      .map((tool) => ({
        id: tool.source,
        label: sourceLabel(tool.source),
        color: sourceColor(tool.source),
        tokens: tool.tokens,
        costUsd: tool.costUsd,
      })),
    [availableTools, selectedTools],
  );

  const topModels = useMemo(
    () => {
      if (selectedTools.length === 0) return distributions.models.slice(0, 3);

      const selected = new Set(selectedTools);
      const models = new Map<
        string,
        { tokens: number; costUsd: number; bySource: Map<string, number> }
      >();
      for (const tool of availableTools) {
        if (!selected.has(tool.source)) continue;
        for (const model of tool.models) {
          const entry = models.get(model.model) ?? {
            tokens: 0,
            costUsd: 0,
            bySource: new Map<string, number>(),
          };
          entry.tokens += model.tokens;
          entry.costUsd += model.costUsd;
          entry.bySource.set(
            tool.source,
            (entry.bySource.get(tool.source) ?? 0) + model.tokens,
          );
          models.set(model.model, entry);
        }
      }

      return [...models.entries()]
        .map(([model, usage]) => {
          const dominantSource = [...usage.bySource.entries()].sort(
            (a, b) => b[1] - a[1],
          )[0]?.[0] ?? 'unknown';
          return {
            id: model,
            label: model,
            color: sourceColor(dominantSource),
            tokens: usage.tokens,
            costUsd: usage.costUsd,
          };
        })
        .sort((a, b) => b.tokens - a.tokens)
        .slice(0, 3);
    },
    [availableTools, distributions.models, selectedTools],
  );

  const modelProgressTotal = useMemo(() => {
    if (selectedTools.length === 0) return visibleSummary.totalTokens;
    const selected = new Set(selectedTools);
    return availableTools.reduce(
      (total, tool) => total + (selected.has(tool.source) ? tool.tokens : 0),
      0,
    );
  }, [availableTools, selectedTools, visibleSummary.totalTokens]);

  return (
    <div className="tray-popover font-sans text-foreground" style={POPOVER_SHELL_STYLE}>
      <header
        ref={headerRef}
        className="tray-popover__header flex items-center justify-between gap-2 px-4 py-2"
      >
        <h1 className="min-w-0 flex-1 py-1 text-sm font-semibold text-foreground">{t('desktop.tray.overview')}</h1>
        <div className="flex items-center gap-1.5">
          <Tooltip closeDelay={80} delay={100}>
            <Button
              aria-label={t(customizing ? 'desktop.tray.saveOverview' : 'desktop.tray.editOverview')}
              aria-expanded={customizing}
              aria-controls={customizationId}
              className="pressable-control size-8 min-h-8 min-w-8 shrink-0 p-0"
              isIconOnly
              onPress={() => setCustomizing(open => !open)}
              size="sm"
              variant="tertiary"
            >
              <span className="icon-swap-slot" aria-hidden="true">
                {customizing ? <Check key="save" className="icon-swap-item size-4 text-success" /> : <Pencil key="edit" className="icon-swap-item size-4" />}
              </span>
            </Button>
            <Tooltip.Content placement="bottom"><p>{t(customizing ? 'desktop.tray.save' : 'desktop.tray.edit')}</p></Tooltip.Content>
          </Tooltip>
          <ThemeToggle />
        </div>
      </header>

      <div className="tray-popover__body max-w-full">
        <div ref={contentRef} className="flex flex-col gap-2.5 px-4 pb-4">
          <AnimatedDisclosure open={customizing} unmountWhenClosed>
            <section
              id={customizationId}
              aria-label={t('desktop.tray.customizeRegion')}
              className="rounded-2xl bg-surface p-3"
            >
              <div className="mb-2 flex items-center justify-between">
                <h2 className="text-sm font-medium">{t('desktop.tray.visibleModules')}</h2>
                <button
                  type="button"
                  className="tray-overview-button text-xs text-accent-soft-foreground"
                  onClick={reset}
                >
                  {t('desktop.tray.resetDefaults')}
                </button>
              </div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-1">
                {TRAY_OVERVIEW_MODULES.map(({ id, labelKey }) => (
                  <label
                    key={id}
                    className="flex cursor-pointer items-center gap-2 py-1.5 text-xs"
                  >
                    <input
                      type="checkbox"
                      checked={visibility[id]}
                      onChange={(event) => setEnabled(id, event.target.checked)}
                    />
                    {t(labelKey)}
                  </label>
                ))}
              </div>
              {saveFailed && (
                <p role="status" className="mt-2 text-xs text-danger">
                  {t('desktop.tray.saveFailed')}
                </p>
              )}
            </section>
          </AnimatedDisclosure>

          <SubscriptionUsageGrid
            cardsHidden={!visibility.subscriptions}
            className="grid-cols-1 gap-2.5"
            summaryOnly
          />

          {hasUsage && (
            <div className="flex min-w-0 items-center gap-2">
              <Tabs
                className="w-fit shrink-0 text-center"
                selectedKey={range}
                onSelectionChange={(key) => {
                  const next = String(key) as DashboardRange;
                  if (next === range) return;
                  setRange(next);
                }}
              >
                <Tabs.ListContainer>
                  <Tabs.List
                    aria-label={t('usage.filter.timeRange')}
                    className="w-fit *:h-6 *:w-fit *:px-3 *:text-sm *:font-normal *:data-[selected=true]:text-accent-foreground"
                  >
                    <Tabs.Tab id="today">
                      <span className="text-xs font-normal">{t('usage.range.today')}</span>
                      <Tabs.Indicator className="bg-accent motion-reduce:transition-none" />
                    </Tabs.Tab>
                    <Tabs.Tab id="last-7-days">
                      <span className="text-xs font-normal">7D</span>
                      <Tabs.Indicator className="bg-accent motion-reduce:transition-none" />
                    </Tabs.Tab>
                    <Tabs.Tab id="last-30-days">
                      <span className="text-xs font-normal">30D</span>
                      <Tabs.Indicator className="bg-accent motion-reduce:transition-none" />
                    </Tabs.Tab>
                    <Tabs.Tab id="last-90-days">
                      <span className="text-xs font-normal">90D</span>
                      <Tabs.Indicator className="bg-accent motion-reduce:transition-none" />
                    </Tabs.Tab>
                  </Tabs.List>
                </Tabs.ListContainer>
              </Tabs>

              <div className="flex min-h-8 min-w-0 shrink-0 items-center">
                {availableTools.length > 0 || selectedTools.length > 0 ? (
                  <ToolChannelSelect
                    selectedTools={selectedTools}
                    tools={availableTools}
                    onChange={setSelectedTools}
                  />
                ) : null}
              </div>
            </div>
          )}

          <div>
            {hasUsage && !effectiveLoading && effectiveError && <div role="status" className="grid justify-items-start gap-1 px-2 py-2 text-xs text-muted">
              <p>{usageErrorDescription(effectiveError, locale)}</p>
              {feedback.stale && <p>{t('usage.activity.staleReading')}</p>}
              {effectiveError !== EMPTY_USAGE_MESSAGE && <Button size="sm" variant="secondary" onPress={feedback.retry}>{t('usage.detail.retry')}</Button>}
            </div>}
            {!hasUsage ? (
              !visibility.subscriptions && !visibility.activity ? (
                <div className="py-4 text-center text-xs text-muted">
                  <p>{t('desktop.tray.modulesHidden')}</p>
                  <button
                    type="button"
                    className="tray-overview-button mt-2 text-accent-soft-foreground"
                    onClick={reset}
                  >
                    {t('desktop.tray.restoreDefaults')}
                  </button>
                </div>
              ) : null
            ) : effectiveLoading ? (
              <div className="relative isolate">
                <span role="status" className="sr-only">{t('usage.page.loading')}</span>
                <TrayLoadingSkeleton visibility={visibility} />
              </div>
            ) : feedback.metricsUnavailable || effectiveError === EMPTY_USAGE_MESSAGE ? null : (
              <div className="relative isolate grid gap-3.5">
                <DashboardRangeSyncOverlay visible={effectiveRefreshing} />
                {metrics.some((metric) => visibility[metric.id]) && (
                  <section aria-label={t('usage.page.overview')} className="grid grid-cols-2 gap-2.5">
                    {metrics
                      .filter((metric) => visibility[metric.id])
                      .map((metric) => (
                        <Card
                          key={metric.id}
                          className="h-[5.5rem] min-h-[5.5rem] min-w-0 overflow-hidden rounded-2xl p-3"
                        >
                          <Card.Content className="grid h-full grid-rows-[1.25rem_1fr] content-start gap-3 p-0">
                            <div className="flex h-5 min-w-0 items-center justify-between gap-2">
                              <p className="min-w-0 truncate text-xs font-medium leading-5 text-muted">
                                {metric.label}
                              </p>
                              <div className="flex h-5 shrink-0 items-center justify-end">
                                {metric.trend ? (
                                  <MetricTrend
                                    display={metric.trendDisplay}
                                    locale={locale}
                                    trend={metric.trend}
                                  />
                                ) : metric.badge ? (
                                  <span className="truncate text-[10px] leading-4 text-muted">
                                    {metric.badge}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                            <div className="grid grid-cols-[minmax(0,1fr)_64px] items-end gap-2">
                              {metric.id === 'cost' && costLoading ? (
                                <div aria-label={t('usage.overview.costLoading')} className="min-w-0 truncate text-lg font-semibold leading-7 tracking-tight text-muted">
                                  <Skeleton aria-hidden="true" className="h-7 w-20 rounded-md" />
                                </div>
                              ) : metric.id === 'cost' && costUnavailable ? (
                                <div aria-label={t('usage.overview.costUnavailable')} className="min-w-0 truncate text-lg font-semibold leading-7 tracking-tight text-muted">
                                  —
                                </div>
                              ) : metric.id === 'cost' && costUnknown ? (
                                <div aria-label={t('usage.overview.costUnknown')} className="min-w-0 truncate text-lg font-semibold leading-7 tracking-tight text-foreground tabular-nums" title={t('usage.common.unknown')}>
                                  —
                                </div>
                              ) : (
                                <MetricValue
                                  ariaLabel={metric.ariaLabel}
                                  exactFormat={metric.exactFormat}
                                  format={metric.format}
                                  label={metric.label}
                                  value={metric.value}
                                />
                              )}
                              <MetricSparkline
                                isIncrease={(metric.trend?.changeValue ?? 0) >= 0}
                                label={metric.trendLabel}
                                values={metric.trendValues}
                              />
                            </div>
                          </Card.Content>
                        </Card>
                      ))}
                  </section>
                )}

                {visibility.trend && (
                  <DailyUsageTrendCard
                    compact
                    hourly={dataRange === 'today'}
                    hourlyRows={visibleTrendRows.hourlyRows}
                    rangeDays={rangeDays}
                    rows={visibleTrendRows.dailyRows}
                  />
                )}

                {visibility.tools && topTools.length > 0 && (
                  <DistributionMiniCard
                    locale={locale}
                    rows={topTools}
                    title={t('desktop.tray.topTools', { count: topTools.length })}
                    totalTokens={visibleSummary.totalTokens}
                  />
                )}

                {visibility.models && topModels.length > 0 && (
                  <DistributionMiniCard
                    locale={locale}
                    rows={topModels}
                    title={t('desktop.tray.topModels', { count: topModels.length })}
                    totalTokens={modelProgressTotal}
                  />
                )}
              </div>
            )}
          </div>

          {visibility.activity && (
            <details className="group/activity" onToggle={event => setActivityOpen(event.currentTarget.open)}>
              <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded text-xs text-muted focus-visible:outline-2 focus-visible:outline-accent">
                <ChevronRight className="chevron-indicator size-3.5 shrink-0 group-open/activity:rotate-90" aria-hidden="true" />
                {t('experience.activity')}
              </summary>
              {activityOpen && <div className="panel-arrival pt-3"><AgentActivityList /></div>}
            </details>
          )}
        </div>
      </div>

      <footer
        ref={footerRef}
        className="tray-popover__footer flex items-center gap-1.5 px-4 py-2"
      >
        {syncStatus === 'ready' && lastSyncAt && <Check aria-hidden className="size-3 shrink-0 text-success" />}
        <div role="status" className="min-w-0 text-xs text-muted">
          {syncStatus === 'loading' && t('usage.page.loading')}
          {syncStatus === 'error' && <p className="text-warning">{t('desktop.tray.syncUnavailable')}</p>}
          {(lastSyncAt || syncStatus === 'ready') && <span title={lastSyncAt
            ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(lastSyncAt))
            : undefined}>
            {t('desktop.tray.lastSynced', { time: formatLastSyncTime(lastSyncAt, now, locale) })}
          </span>}
        </div>
        {syncStatus === 'error' && <Button size="sm" variant="tertiary" onPress={() => void reloadSyncStatus()}>{t('usage.detail.retry')}</Button>}
        <Button
          type="button"
          className="pressable-control ml-auto h-8 min-h-8 shrink-0 gap-1.5 rounded-lg px-2.5 text-xs"
          size="sm"
          variant="secondary"
          onPress={() => window.tud?.showMainWindow?.()}
        >
          {t('desktop.tray.openMain')}
          <span aria-hidden="true">↗</span>
        </Button>
      </footer>
    </div>
  );
}

/** Preserve the tray's final content rhythm while the first dataset loads. */
function TrayLoadingSkeleton({
  visibility,
}: {
  visibility: TrayOverviewVisibility;
}) {
  const { t } = useTranslation();
  const metricCount = [
    visibility.cost,
    visibility.totalTokens,
    visibility.inputTokens,
    visibility.outputTokens,
  ].filter(Boolean).length;
  return (
    <div aria-label={t('usage.page.loading')} className="grid gap-3.5" role="status">
      {metricCount > 0 && (
        <section aria-hidden="true" className="grid grid-cols-2 gap-2.5">
          {Array.from({ length: metricCount }, (_, index) => (
            <Card
              className="h-[5.5rem] min-h-[5.5rem] min-w-0 overflow-hidden rounded-2xl p-3"
              key={index}
            >
              <Card.Content className="grid grid-rows-[auto_auto] content-start gap-4 p-0">
                <div className="flex items-center justify-between gap-2">
                  <Skeleton className="h-3 w-14 rounded-md" />
                  <Skeleton className="h-5 w-12 rounded-full" />
                </div>
                <div className="grid grid-cols-[minmax(0,1fr)_64px] items-end gap-2">
                  <Skeleton className="h-6 w-20 rounded-md" />
                  <Skeleton className="h-6 w-16 justify-self-end rounded-md" />
                </div>
              </Card.Content>
            </Card>
          ))}
        </section>
      )}

      {visibility.trend && (
        <Card aria-hidden="true" className="overflow-hidden rounded-2xl p-3">
          <Card.Header className="flex-row items-center justify-between">
            <Skeleton className="h-4 w-20 rounded-md" />
            <Skeleton className="h-6 w-24 rounded-lg" />
          </Card.Header>
          <Card.Content>
            <Skeleton className="h-40 w-full rounded-xl" />
          </Card.Content>
        </Card>
      )}

      {Array.from(
        { length: Number(visibility.tools) + Number(visibility.models) },
        (_, index) => (
          <Card aria-hidden="true" className="rounded-2xl" key={index}>
            <Card.Header className="pb-0">
              <Skeleton className="h-4 w-28 rounded-md" />
            </Card.Header>
            <Card.Content className="space-y-3 pt-4">
              {Array.from({ length: 3 }, (_, row) => (
                <div
                  className="grid grid-cols-[1fr_5rem] items-center gap-3"
                  key={row}
                >
                  <Skeleton className="h-4 w-28 rounded-md" />
                  <Skeleton className="h-4 w-16 justify-self-end rounded-md" />
                </div>
              ))}
            </Card.Content>
          </Card>
        ),
      )}
    </div>
  );
}

function formatLastSyncTime(lastSyncAt: string | null, now: number, locale: SupportedLocale): string {
  if (!lastSyncAt) return translate(locale, 'desktop.tray.never');
  const date = new Date(lastSyncAt);
  const timestamp = date.getTime();
  if (Number.isNaN(timestamp)) return translate(locale, 'desktop.tray.unknown');

  const elapsedSeconds = Math.max(0, Math.floor((now - timestamp) / 1_000));
  if (elapsedSeconds < 60) return translate(locale, 'desktop.tray.justNow');

  if (elapsedSeconds < 7 * 24 * 60 * 60) {
    return formatDistanceToNow(date, { addSuffix: true, locale: { 'zh-CN': zhCN, en: enUS, ja, ko }[locale] });
  }

  return new Intl.DateTimeFormat(locale, {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(date);
}

function MetricTrend({
  display,
  locale,
  trend,
}: {
  display: 'percent' | 'tokens';
  locale: SupportedLocale;
  trend: { changePct: number; changeValue: number };
}) {
  const { t } = useTranslation();
  const isIncrease = trend.changeValue >= 0;
  const label =
    display === 'tokens'
      ? `${isIncrease ? '+' : '−'}${formatTokens(Math.abs(trend.changeValue), undefined, locale)}`
      : `${Math.abs(trend.changePct).toFixed(1)}%`;

  return (
    <Chip
      aria-label={t(isIncrease ? 'usage.overview.increaseAria' : 'usage.overview.decreaseAria', { value: label })}
      className="shrink-0"
      color={isIncrease ? 'success' : 'danger'}
      size="sm"
      variant="soft"
    >
      <span aria-hidden="true">{isIncrease ? '↑' : '↓'}</span>
      <Chip.Label className="tabular-nums">{label}</Chip.Label>
    </Chip>
  );
}

function MetricValue({
  ariaLabel,
  exactFormat,
  format,
  label,
  value,
}: {
  ariaLabel?: string;
  exactFormat: (value: number) => string;
  format: (value: number) => string;
  label: string;
  value: number;
}) {
  const formattedValue = format(value);
  const fullLabel = ariaLabel ?? `${label} ${exactFormat(value)}`;

  return (
    <span
      aria-label={fullLabel}
      className="min-w-0 truncate text-lg font-semibold leading-7 tracking-tight text-foreground tabular-nums"
      title={fullLabel}
    >
      <span key={formattedValue} className="metric-reading">{formattedValue}</span>
    </span>
  );
}

/** Compact, non-interactive trend cue for metric cards. */
function MetricSparkline({
  isIncrease,
  label,
  values,
}: {
  isIncrease: boolean;
  label: string;
  values: number[];
}) {
  const gradientId = useId().replace(/:/g, '');
  const points = useMemo(
    () => values.filter((value) => Number.isFinite(value)),
    [values],
  );

  if (points.length < 2) {
    return (
      <div
        aria-hidden="true"
        className="h-6 w-16 justify-self-end"
      />
    );
  }

  const width = 64;
  const height = 24;
  const padding = 2;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const stroke = isIncrease ? 'var(--chart-2)' : 'var(--chart-5)';
  const path = points
    .map((value, index) => {
      const x =
        padding +
        (index / Math.max(points.length - 1, 1)) * (width - padding * 2);
      const y =
        height -
        padding -
        ((value - min) / span) * (height - padding * 2);
      return `${index === 0 ? 'M' : 'L'} ${x.toFixed(2)} ${y.toFixed(2)}`;
    })
    .join(' ');

  return (
    <div
      aria-label={label}
      className="pointer-events-none h-6 w-16 justify-self-end"
      role="img"
    >
      <svg
        aria-hidden="true"
        className="h-full w-full overflow-visible"
        viewBox={`0 0 ${width} ${height}`}
      >
        <defs>
          <linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor={stroke} stopOpacity={0.24} />
            <stop offset="100%" stopColor={stroke} stopOpacity={0} />
          </linearGradient>
        </defs>
        <path
          d={`${path} L ${width - padding} ${height} L ${padding} ${height} Z`}
          fill={`url(#${gradientId})`}
        />
        <path
          d={path}
          fill="none"
          stroke={stroke}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.5"
        />
      </svg>
    </div>
  );
}

function DistributionMiniCard({
  locale,
  title,
  rows,
  totalTokens,
}: {
  locale: SupportedLocale;
  title: string;
  rows: Array<{ id: string; label: string; color: string; tokens: number; costUsd: number }>;
  totalTokens: number;
}) {
  const { t } = useTranslation();
  return (
    <Card className="h-fit min-w-0 self-start rounded-2xl p-3">
      {/* Override Card.Content flex-1 so a stretched grid cell cannot inflate empty rows. */}
      <Card.Content className="grid flex-none! gap-2.5 p-0">
        <p className="text-xs font-medium text-muted">{title}</p>
        {rows.map((row) => {
          const pct = totalTokens > 0 ? (row.tokens / totalTokens) * 100 : 0;
          return (
            <div
              className="grid grid-cols-[minmax(0,132px)_minmax(0,1fr)_auto] items-center gap-x-2"
              key={row.id}
            >
              <span className="truncate text-xs font-medium text-foreground">
                {row.label}
              </span>
              <ProgressBar
                aria-label={t('desktop.tray.shareAria', { label: row.label, percent: pct.toFixed(1) })}
                className="w-full"
                maxValue={100}
                size="sm"
                value={pct}
              >
                <ProgressBar.Track className="h-2 rounded-full bg-surface-secondary">
                  <ProgressBar.Fill
                    className="rounded-full"
                    style={{ backgroundColor: row.color }}
                  />
                </ProgressBar.Track>
              </ProgressBar>
              <span className="text-right text-xs font-semibold tabular-nums text-foreground">
                {formatTokens(row.tokens, undefined, locale)}
              </span>
            </div>
          );
        })}
      </Card.Content>
    </Card>
  );
}
