import type { DashboardToolUsageRow } from '../../../../../packages/dashboard/src/lib/dashboard-model.ts';
import { memo, useEffect, useId, useMemo, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { createPortal } from 'react-dom';
import { Card } from '@heroui/react';
import { useTranslation } from 'quotern-i18n/react';
import { CHART_TOOLTIP_SURFACE_CLASSNAME } from '../../../../../packages/dashboard/src/components/ChartPrimitives';
import { ProviderIcon } from '@/components/ProviderIcon';
import {
  buildToolModelStackedChart,
  type ToolModelChartSegment,
  type ToolModelChartSeries,
  type ToolModelStackedChartRow,
} from '../../../../../packages/dashboard/src/lib/chart-data';
import { formatPct, formatTokens, formatUsageCost } from '../../../../../packages/dashboard/src/lib/format';
import { sourceLabel } from '../../../../../packages/dashboard/src/lib/tokens';
import { cn } from '../../../../../packages/dashboard/src/lib/utils';
import { UsageRowDetails } from '../../../../../packages/dashboard/src/components/UsageRowDetails';

const TOOL_ROW_HEIGHT = 56;
const MAX_VISIBLE_TOOL_ROWS = 7;

function percentage(part: number, total: number) {
  if (total <= 0) return 0;
  return (part / total) * 100;
}

export const ToolModelUsagePanel = memo(function ToolModelUsagePanel({
  rows,
}: {
  rows: DashboardToolUsageRow[];
}) {
  const { t } = useTranslation();
  const headingId = useId();
  const viewTotalTokens = useMemo(
    () => rows.reduce((sum, row) => sum + row.tokens, 0),
    [rows],
  );

  const viewRows = useMemo(
    () =>
      rows.map((row) => ({
        ...row,
        pct: percentage(row.tokens, viewTotalTokens),
      })),
    [rows, viewTotalTokens],
  );

  const chart = useMemo(
    () => buildToolModelStackedChart(viewRows),
    [viewRows],
  );
  const chartMaximum = Math.max(
    1,
    viewTotalTokens,
    ...chart.rows.map((row) => row.tokens),
  );
  const hasScrollableRows = chart.rows.length > MAX_VISIBLE_TOOL_ROWS;
  return (
    <Card className="min-w-0 overflow-hidden rounded-2xl">
      <Card.Header className="flex-row items-start justify-between gap-3 pb-0">
        <div className="min-w-0">
          <Card.Title id={headingId}>{t('usage.tool.heading')}</Card.Title>
        </div>
        <Link to="/pricing" search={{ q: '' }} className="shrink-0 rounded px-1 py-1 text-xs text-muted underline underline-offset-4 hover:text-foreground focus-visible:outline-2 focus-visible:outline-accent">
          {t('usage.tool.viewPrices')}
        </Link>
      </Card.Header>

      <Card.Content className="pt-2">
        {rows.length === 0 ? (
          <p className="flex min-h-52 items-center justify-center px-4 text-center text-sm text-muted">
            {t('usage.tool.empty')}
          </p>
        ) : (
          <div
            aria-labelledby={headingId}
            className="min-w-0"
            role="region"
          >
            {chart.rows.length === 0 ? (
              <p className="mt-4 flex min-h-40 items-center justify-center px-4 text-center text-sm text-muted">
                {t('usage.tool.filteredEmpty')}
              </p>
            ) : (
              <>
                <div
                  aria-label={
                    hasScrollableRows ? t('usage.tool.scrollAria') : undefined
                  }
                  className="min-w-0 overscroll-contain overflow-y-auto pr-1 focus:[outline:none]"
                  style={{
                    maxHeight: TOOL_ROW_HEIGHT * MAX_VISIBLE_TOOL_ROWS,
                  }}
                  tabIndex={hasScrollableRows ? 0 : undefined}
                >
                  <div
                    aria-labelledby={headingId}
                    className="w-full min-w-0 space-y-1"
                  >
                    {chart.rows.map(row => <UsageRowDetails key={row.source} title={sourceLabel(row.source)} tokens={row.tokens} costUsd={row.costUsd} unpricedTokens={row.unpricedTokens}
                      models={chart.series.flatMap(item => { const segment = row.segments[item.key]; return segment ? [{ ...segment, label: segment.model, color: item.color }] : []; })}>
                      <div className="grid w-full min-w-0 grid-cols-[minmax(0,7rem)_minmax(0,1fr)_60px] items-center gap-x-2 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)_60px] sm:gap-x-3">
                        <ToolLabelColumn rows={[row]} />
                        <ToolStackedBars chartMaximum={chartMaximum} rows={[row]} series={chart.series} />
                        <ToolValueColumn rows={[row]} />
                      </div>
                    </UsageRowDetails>)}
                  </div>
                </div>

                <AccessibleUsageDetails
                  rows={chart.rows}
                  series={chart.series}
                />
              </>
            )}
          </div>
        )}
      </Card.Content>
    </Card>
  );
});

function ToolLabelColumn({ rows }: { rows: ToolModelStackedChartRow[] }) {
  const { t } = useTranslation();
  return (
    <div className="min-w-0" aria-hidden="true">
      {rows.map((row) => (
        <div
          className="flex min-w-0 items-center gap-1.5 sm:gap-2"
          key={row.source}
          style={{ height: TOOL_ROW_HEIGHT }}
        >
          <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-white sm:size-8 sm:rounded-lg">
            <ProviderIcon provider={row.source} size={18} onLightBackground />
          </span>
          <span className="min-w-0">
            <span
              className="block truncate text-xs font-semibold text-foreground sm:text-sm"
              title={sourceLabel(row.source)}
            >
              {sourceLabel(row.source)}
            </span>
            <span
              className="mt-0.5 block text-[11px] leading-4 text-muted tabular-nums"
              title={`${t('usage.common.modelCount', { count: row.modelCount })} · ${formatUsageCost(row)}`}
            >
              {t('usage.common.modelCount', { count: row.modelCount })}<span className="hidden sm:inline"> · </span><span className="block whitespace-nowrap sm:inline">{formatUsageCost(row)}</span>
            </span>
          </span>
        </div>
      ))}
    </div>
  );
}

interface HoveredSegment {
  color: string;
  row: ToolModelStackedChartRow;
  segment: ToolModelChartSegment;
  x: number;
  y: number;
}

function ToolStackedBars({
  chartMaximum,
  rows,
  series,
}: {
  chartMaximum: number;
  rows: ToolModelStackedChartRow[];
  series: ToolModelChartSeries[];
}) {
  const { t } = useTranslation();
  const [hovered, setHovered] = useState<HoveredSegment | null>(null);
  const hasHovered = hovered !== null;
  useEffect(() => {
    if (!hasHovered) return;
    const clear = () => setHovered(null);
    const keydown = (event: KeyboardEvent) => { if (event.key === 'Escape') clear(); };
    window.addEventListener('scroll', clear, true);
    window.addEventListener('resize', clear);
    window.addEventListener('keydown', keydown);
    return () => {
      window.removeEventListener('scroll', clear, true);
      window.removeEventListener('resize', clear);
      window.removeEventListener('keydown', keydown);
    };
  }, [hasHovered]);

  return (
    <div className="relative min-w-0">
      {rows.map((row) => {
        const barWidthPct = Math.min(100, (row.tokens / chartMaximum) * 100);
        const activeSegments = series.flatMap((item) => {
          const segment = row.segments[item.key];
          if (!segment || segment.tokens <= 0) return [];
          return [{ item, segment }];
        });

        return (
          <div
            className="flex items-center"
            key={row.source}
            style={{ height: TOOL_ROW_HEIGHT }}
          >
            <div className="relative h-7 w-full overflow-hidden rounded-[6px] bg-surface-tertiary">
              <div
                className="absolute inset-y-0 left-0 flex overflow-hidden"
                style={{
                  borderRadius:
                    barWidthPct >= 99.95 ? '6px' : '6px 0 0 6px',
                  width: `${barWidthPct}%`,
                }}
              >
                {activeSegments.map(({ item, segment }) => {
                  const modelWidthPct =
                    row.tokens > 0 ? (segment.tokens / row.tokens) * 100 : 0;

                  return (
                    <div
                      className="h-full cursor-default"
                      key={item.key}
                      onMouseEnter={(event) => {
                        const rect = event.currentTarget.getBoundingClientRect();
                        setHovered({
                          color: item.color,
                          row,
                          segment,
                          x: rect.left + rect.width / 2,
                          y: rect.top,
                        });
                      }}
                      onMouseLeave={() => setHovered(null)}
                      onMouseMove={(event) => {
                        const rect = event.currentTarget.getBoundingClientRect();
                        setHovered({
                          color: item.color,
                          row,
                          segment,
                          x: rect.left + rect.width / 2,
                          y: rect.top,
                        });
                      }}
                      style={{
                        backgroundColor: item.color,
                        flex: `0 0 ${modelWidthPct}%`,
                        opacity: item.isUnattributed ? 0.55 : 1,
                      }}
                    />
                  );
                })}
              </div>
            </div>
          </div>
        );
      })}

      {hovered &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            aria-live="polite"
            className="pointer-events-none fixed z-9999"
            role="status"
            style={{ left: hovered.x, top: hovered.y }}
          >
            <div
              className={cn(
                'floating-tooltip-surface grid min-w-52 -translate-x-1/2 -translate-y-[calc(100%+8px)] gap-2 px-3 py-2.5 text-xs',
                CHART_TOOLTIP_SURFACE_CLASSNAME,
              )}
            >
              <div className="flex min-w-0 items-center gap-2">
                <ProviderIcon provider={hovered.row.source} size={15} />
                <span className="truncate font-semibold">
                  {sourceLabel(hovered.row.source)}
                </span>
              </div>
              <div className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden="true"
                  className="size-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: hovered.color }}
                />
                <span
                  className="truncate font-normal"
                  title={hovered.segment.model}
                >
                  {hovered.segment.model}
                </span>
              </div>
              <span className="text-muted tabular-nums">
                {formatTokens(hovered.segment.tokens)} ·{' '}
                {formatUsageCost(hovered.segment)} ·{' '}
                {formatPct(hovered.segment.pct)}
              </span>
              <span className="text-[10px] text-muted">
                {t('usage.tool.shareOfAgent', { agent: sourceLabel(hovered.row.source) })}
              </span>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

function ToolValueColumn({ rows }: { rows: ToolModelStackedChartRow[] }) {
  return (
    <div aria-hidden="true" className="min-w-0">
      {rows.map((row) => (
        <div
          className="flex min-w-0 flex-col items-end justify-center text-right"
          key={row.source}
          style={{ height: TOOL_ROW_HEIGHT }}
        >
          <strong className="text-xs font-semibold text-foreground tabular-nums sm:text-sm">
            {formatPct(row.pct)}
          </strong>
          <span className="mt-0.5 max-w-full truncate text-[9px] text-muted tabular-nums sm:text-[11px]">
            {formatTokens(row.tokens)}
          </span>
        </div>
      ))}
    </div>
  );
}

function AccessibleUsageDetails({
  rows,
  series,
}: {
  rows: ToolModelStackedChartRow[];
  series: ToolModelChartSeries[];
}) {
  const { t } = useTranslation();
  return (
    <div className="sr-only">
      <h4>{t('usage.tool.accessibleHeading')}</h4>
      <ol>
        {rows.map((row) => (
          <li key={row.source}>
            {t('usage.tool.accessibleRow', {
              agent: sourceLabel(row.source), tokens: formatTokens(row.tokens),
              cost: formatUsageCost(row), percent: formatPct(row.pct),
              models: t('usage.common.modelCount', { count: row.modelCount }),
            })}
            <ul>
              {series.map((item) => {
                const segment = row.segments[item.key];
                if (!segment) return null;

                return (
                  <li key={item.key}>
                    {t('usage.tool.accessibleModelRow', {
                      model: segment.model, tokens: formatTokens(segment.tokens),
                      cost: formatUsageCost(segment), percent: formatPct(segment.pct),
                    })}
                  </li>
                );
              })}
            </ul>
          </li>
        ))}
      </ol>
    </div>
  );
}
