import type { DashboardDailyUsageRow } from '../../../../../packages/dashboard/src/lib/dashboard-model.ts';
import { type DashboardHourlyUsageRow } from '../../../../../packages/dashboard/src/lib/dashboard-hourly.ts';
import { memo, useId, useMemo, useState } from 'react';
import { Card } from '@heroui/react';
import { useTranslation } from 'quotern-i18n/react';
import {
  Area,
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  XAxis,
  YAxis,
} from 'recharts';
import {
  CHART_TOOLTIP_SURFACE_CLASSNAME,
  ChartContainer,
  ChartTooltip,
  type ChartConfig,
} from '../../../../../packages/dashboard/src/components/ChartPrimitives';
import { DashboardMetricTabs } from '../../../../../packages/dashboard/src/components/DashboardMetricTabs';
import {
  buildUsageTrendChartRows,
  type UsageTrendChartPoint,
} from 'quotern-core/dashboard-trend';
import { formatDashboardMetricCompact } from '@/lib/dashboard-metric-format';
import { formatTokens, formatUsd } from '../../../../../packages/dashboard/src/lib/format';
import { cn } from '../../../../../packages/dashboard/src/lib/utils';

const METRICS = ['tokens', 'cost'] as const;
type TrendMetric = (typeof METRICS)[number];

const CHART_CONFIG = {
  inputTokens: {
    label: 'usage.common.input',
    color: 'var(--chart-1)',
  },
  cachedInputTokens: {
    label: 'usage.chart.cachedInput',
    color: 'var(--chart-3)',
  },
  outputTokens: {
    label: 'usage.common.output',
    color: 'var(--chart-2)',
  },
  otherTokens: {
    label: 'usage.common.other',
    color: 'var(--chart-6)',
  },
  totalTokens: {
    label: 'usage.common.totalTokens',
    color: 'var(--chart-4)',
  },
  costUsd: {
    label: 'usage.common.cost',
    color: 'var(--chart-5)',
  },
} satisfies ChartConfig;

export const DailyUsageTrendCard = memo(function DailyUsageTrendCard({
  className = '',
  compact = false,
  hourly = false,
  hourlyRows = [],
  rows,
  dayScoped = false,
  rangeDays = 7,
  rangeLabel,
}: {
  className?: string;
  /** Compact tray layout; data, metrics and interactions remain unchanged. */
  compact?: boolean;
  hourly?: boolean;
  hourlyRows?: DashboardHourlyUsageRow[];
  rows: DashboardDailyUsageRow[];
  /** Heatmap day filter — use 「当日」 copy instead of 「今日」. */
  dayScoped?: boolean;
  /** Selected multi-day window; ignored in hourly / today mode. */
  rangeDays?: number;
  rangeLabel?: string;
}) {
  const { t } = useTranslation();
  const chartConfig = Object.fromEntries(
    Object.entries(CHART_CONFIG).map(([key, value]) => [key, { ...value, label: t(value.label) }]),
  ) as ChartConfig;
  const gradientId = useId().replace(/:/g, '');
  const [metric, setMetric] = useState<TrendMetric>('tokens');

  const chartRows = useMemo(
    () => buildUsageTrendChartRows({ dailyRows: rows, hourly, hourlyRows }),
    [hourly, hourlyRows, rows],
  );
  const xAxisInterval = hourly
    ? 2
    : Math.max(0, Math.ceil(chartRows.length / (compact ? 5 : 8)) - 1);

  const title = hourly
    ? dayScoped
      ? t('usage.chart.dayTrend')
      : t('usage.chart.todayTrend')
    : t('usage.chart.dailyTrend');
  const description = hourly
    ? dayScoped
      ? t('usage.chart.dayDescription')
      : t('usage.chart.todayDescription')
    : t('usage.chart.rangeDescription', { range: rangeLabel ?? t('usage.range.lastDays', { count: rangeDays }) });

  return (
    <Card className={`${compact ? 'min-w-0 p-3' : 'h-full min-w-0'} overflow-hidden rounded-2xl ${className}`}>
      <Card.Header className={`flex-row flex-nowrap items-start justify-between gap-3 ${compact ? 'p-0' : 'pb-0'}`}>
        <div className="min-w-0 flex-1">
          <Card.Title className={compact ? 'text-sm' : undefined}>{title}</Card.Title>
          <Card.Description className={compact ? 'sr-only' : 'mt-1'}>
            {description}
          </Card.Description>
        </div>
        <DashboardMetricTabs
          ariaLabel={t(hourly ? 'usage.chart.todayMetric' : 'usage.chart.dailyMetric')}
          metrics={METRICS}
          selectedMetric={metric}
          onMetricChange={setMetric}
        />
      </Card.Header>

      <Card.Content className={compact ? 'px-0 pt-2 pb-0' : 'pt-3'}>
        {chartRows.length === 0 ? (
          <p className="py-12 text-center text-sm text-muted">
            {t('usage.common.noData')}
          </p>
        ) : (
          <ChartContainer
            className={`${compact ? 'h-40' : 'h-[260px]'} w-full`}
            config={chartConfig}
            initialDimension={{ width: 720, height: 260 }}
          >
            <ComposedChart
              accessibilityLayer
              data={chartRows}
                margin={compact
                  ? { top: 8, right: 12, bottom: 0, left: 12 }
                  : { top: 8, right: 8, bottom: 0, left: 0 }}
            >
              <defs>
                <linearGradient id={`${gradientId}-cost`} x1="0" x2="0" y1="0" y2="1">
                  <stop offset="0%" stopColor="var(--color-costUsd)" stopOpacity={0.48} />
                  <stop offset="68%" stopColor="var(--color-costUsd)" stopOpacity={0.18} />
                  <stop offset="100%" stopColor="var(--color-costUsd)" stopOpacity={0} />
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" vertical={false} />
              <XAxis
                axisLine={false}
                dataKey="dateLabel"
                interval={xAxisInterval}
                minTickGap={16}
                tick={{ fontSize: 11 }}
                tickLine={false}
                tickMargin={10}
              />
              {compact ? (
                <YAxis hide />
              ) : metric === 'tokens' ? (
                <YAxis
                  axisLine={false}
                  tickFormatter={(value: number) =>
                    formatDashboardMetricCompact('tokens', value)
                  }
                  tickLine={false}
                  tickMargin={8}
                  width={52}
                />
              ) : (
                <YAxis
                  axisLine={false}
                  tickFormatter={(value: number) => formatUsd(value)}
                  tickLine={false}
                  tickMargin={8}
                  width="auto"
                />
              )}
              <ChartTooltip
                content={<DailyTrendTooltip metric={metric} />}
                cursor={{ fill: 'var(--surface-secondary)' }}
              />
              {metric === 'tokens' ? (
                <>
                  <Bar
                    dataKey="inputTokens"
                    fill="var(--color-inputTokens)"
                    isAnimationActive={false}
                    maxBarSize={hourly ? 20 : 32}
                    stackId="tokens"
                  />
                  <Bar
                    dataKey="cachedInputTokens"
                    fill="var(--color-cachedInputTokens)"
                    isAnimationActive={false}
                    maxBarSize={hourly ? 20 : 32}
                    stackId="tokens"
                  />
                  <Bar
                    dataKey="outputTokens"
                    fill="var(--color-outputTokens)"
                    isAnimationActive={false}
                    maxBarSize={hourly ? 20 : 32}
                    radius={[4, 4, 0, 0]}
                    stackId="tokens"
                  />
                  <Bar
                    dataKey="otherTokens"
                    fill="var(--color-otherTokens)"
                    isAnimationActive={false}
                    maxBarSize={hourly ? 20 : 32}
                    radius={[4, 4, 0, 0]}
                    stackId="tokens"
                  />
                </>
              ) : (
                <>
                  <Area
                    dataKey="costUsd"
                    fill={`url(#${gradientId}-cost)`}
                    fillOpacity={1}
                    isAnimationActive={false}
                    stroke="none"
                    type="monotone"
                  />
                  <Line
                    dataKey="costUsd"
                    dot={false}
                    isAnimationActive={false}
                    stroke="var(--color-costUsd)"
                    strokeLinecap="round"
                    strokeWidth={2}
                    type="monotone"
                  />
                </>
              )}
            </ComposedChart>
          </ChartContainer>
        )}
        {metric === 'cost' && chartRows.some((point) => (point.unpricedTokens ?? 0) > 0) && (
          <p className="mt-2 text-[11px] text-muted">{t('usage.explorer.partial')}</p>
        )}
      </Card.Content>
    </Card>
  );
});

function DailyTrendTooltip({
  active,
  metric,
  payload,
}: {
  active?: boolean;
  metric: TrendMetric;
  payload?: Array<{ payload?: UsageTrendChartPoint }>;
}) {
  const { t } = useTranslation();
  const point = payload?.[0]?.payload;
  if (!active || !point) return null;
  const unpricedTokens = point.unpricedTokens ?? 0;
  const costUnknown = point.totalTokens > 0 && unpricedTokens >= point.totalTokens && point.costUsd === 0;
  const costPartial = unpricedTokens > 0 && !costUnknown;

  return (
    <div
      className={cn(
        'grid min-w-48 gap-2 px-3 py-2.5 text-xs',
        CHART_TOOLTIP_SURFACE_CLASSNAME,
      )}
    >
      <div className="flex items-center justify-between gap-4">
        <span className="font-medium text-overlay-foreground">
          {point.dateLabel}
        </span>
        <span className="font-semibold text-overlay-foreground tabular-nums">
          {metric === 'tokens'
            ? formatTokens(point.totalTokens)
            : costUnknown
              ? t('usage.common.unknown')
              : formatUsd(point.costUsd, undefined, { lowerBound: costPartial })}
        </span>
      </div>
      {metric === 'cost' && costPartial ? (
        <p className="text-[11px] text-muted">{t('usage.overview.unpriced')}</p>
      ) : null}
      {metric === 'tokens' ? (
        <div className="grid gap-1.5 text-muted">
          <DailyTooltipRow
            color="var(--chart-1)"
            label={t('usage.common.input')}
            value={formatTokens(point.inputTokens)}
          />
          <DailyTooltipRow
            color="var(--chart-3)"
            label={t('usage.chart.cachedInput')}
            value={formatTokens(point.cachedInputTokens)}
          />
          <DailyTooltipRow
            color="var(--chart-2)"
            label={t('usage.common.output')}
            value={formatTokens(point.outputTokens)}
          />
          {point.otherTokens > 0 ? (
            <DailyTooltipRow
              color="var(--chart-6)"
              label={t('usage.common.other')}
              value={formatTokens(point.otherTokens)}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function DailyTooltipRow({
  color,
  label,
  value,
}: {
  color: string;
  label: string;
  value: string;
}) {
  return (
    <div className="flex items-center justify-between gap-4 tabular-nums">
      <span className="flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="size-1.5 rounded-full"
          style={{ backgroundColor: color }}
        />
        {label}
      </span>
      <span className="font-medium text-overlay-foreground">{value}</span>
    </div>
  );
}
