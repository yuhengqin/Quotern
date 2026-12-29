import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Button, Checkbox, Skeleton, Table } from '@heroui/react';
import { useTranslation } from 'quotern-i18n/react';
import type { PerformanceGroup, PerformanceReport } from 'quotern-core';
import { request } from '@/lib/api';
import { formatDashboardDateRange } from 'quotern-core/dashboard-range';
import { sourceLabel } from '../lib/tokens';
import { useCachedRangeQuery } from '../hooks/useCachedRangeQuery';
import { DashboardRangeSyncOverlay } from '../components/DashboardRangeSyncOverlay';
import { InsightFilters } from '../components/InsightFilters';
import { ProjectFilter } from '../components/ProjectFilter';
import { sessionProjectDisplay } from '../lib/session-list-display';
import { useRollingDayRange } from '@/hooks/useRollingDayRange';
import { insightQuery } from '../lib/insight-range';
import { InsightSelect } from '../components/InsightSelect';
import { HelpPopover } from '../components/HelpPopover';
import { PerformanceTrend } from '../components/PerformanceTrend';
import { Tooltip } from '../components/Tooltip';
import { loadPerformanceReport, parsePerformanceSearch, performanceQuery, sortPerformanceGroups, type PerformanceSearch, type PerformanceSort } from '../lib/performance-page';
import { parseSessionPageSearch } from '../lib/session-page';
import { useSectionVisit } from '../hooks/useSectionHistory';
import '../i18n/insights-messages';

export function PerformancePage() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const raw = useSearch({ strict: false });
  const search = useMemo(() => parsePerformanceSearch(raw), [raw]);
  const rolling = useRollingDayRange(!search.period && search.range === 'last-24-hours');
  const { key, query } = insightQuery(search, rolling, performanceQuery);
  const load = useCallback(() => loadPerformanceReport(query, url => request<PerformanceReport>(url, { signal: AbortSignal.timeout(30_000) })), [query]);
  const { data, error, loading, retry } = useCachedRangeQuery(key, query, load, true);
  const { key: sampleKey, query: sampleQuery } = insightQuery(search, rolling, filters => performanceQuery(filters, true));
  const loadSamples = useCallback(() => request<PerformanceReport>(sampleQuery, { signal: AbortSignal.timeout(30_000) }), [sampleQuery]);
  const drilled = Boolean(search.sample && sampleQuery !== query);
  const sampleState = useCachedRangeQuery(sampleKey, sampleQuery, loadSamples, Boolean(data) && drilled);
  const samples = data && drilled ? sampleState.data : data;
  const [retained, setRetained] = useState<{ search: PerformanceSearch; report: NonNullable<typeof data> }>();
  useEffect(() => {
    if (data) setRetained({ search, report: data });
  }, [data, search]);
  const displayData = data ?? retained?.report;
  const applied = data ? search : retained?.search ?? search;
  const stale = !data && Boolean(displayData);
  const groupsMatch = Boolean(data) || applied.groupBy === search.groupBy;
  useSectionVisit('/performance', search, Boolean(data && samples) && !loading);
  const latest = useRef<HTMLElement>(null);
  const [showSamples, setShowSamples] = useState<string>();
  useEffect(() => {
    if (showSamples && search.sample === showSamples && !loading && data && (samples || sampleState.error)) {
      setShowSamples(undefined);
      const behavior = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
      latest.current?.scrollIntoView({ block: 'start', behavior });
      latest.current?.focus({ preventScroll: true });
    }
  }, [showSamples, search.sample, loading, data, samples, sampleState.error]);
  const update = (patch: Partial<PerformanceSearch>) => { void navigate({ to: '/performance', search: parsePerformanceSearch({ ...search, sample: undefined, ...patch }), replace: true, resetScroll: false }); };
  const groups = useMemo(
    () => (groupsMatch ? sortPerformanceGroups(displayData?.groups ?? [], search.sort, search.direction) : []),
    [displayData, groupsMatch, search.sort, search.direction],
  );
  const selectGroup = (label: string) => { if (!data) return; setShowSamples(label); update({ sample: label }); };
  const number = (value: number) => new Intl.NumberFormat(i18n.resolvedLanguage, { maximumFractionDigits: 1 }).format(value);
  const latency = (value: number | null) => value === null ? '—' : t('insights.seconds', { value: number(value / 1000) });
  const speed = (value: number | null) => value === null ? '—' : t('insights.tps', { value: number(value) });
  const name = (value: string) => value === 'unknown' ? t('insights.unknown') : value;
  const facetValues = (values: string[] = [], selected: string) => selected && !values.includes(selected) ? [...values, selected] : values;
  const groupLabel = (group: PerformanceGroup) => t(`insights.${group === 'source' ? 'agent' : group}`);
  const count = (n: number) => t('insights.samples', { count: n });
  const periodLabel = ({ period, range, days }: PerformanceSearch) => {
    if (period && !period.fromTime) return formatDashboardDateRange(period);
    if (period?.fromTime || range === 'last-24-hours') return t('usage.range.last24Hours');
    return days === 1 ? t('usage.range.today') : t('usage.range.lastDays', { count: days });
  };
  const agentLabel = (value: string) => value.split(',').map(sourceLabel).join(', ');
  const agentOptions = [...new Set([...(displayData?.facets.sources ?? []), ...search.source.split(','), search.source].filter(Boolean))];
  const previousScope = [periodLabel(applied), applied.source && agentLabel(applied.source), applied.model, applied.project, ...applied.compare].filter(Boolean).join(' · ');
  return <div className="min-w-0 space-y-5 pb-6">
    <InsightFilters title={t('insights.performance')} help={t('insights.performanceHelp')} search={search} onRangeChange={update}>
      <InsightSelect compact label={t('insights.agent')} value={search.source} onChange={source => update({ source })}
        options={[{ id: '', label: t('usage.filter.allAgents') }, ...agentOptions.map(id => ({ id, label: agentLabel(id) }))]} />
      <ProjectFilter project={search.project} onChange={project => update({ project })}
        display={value => value === 'unknown' ? name(value) : sessionProjectDisplay(value)}
        options={facetValues(displayData?.facets.projects, search.project).map(value => ({ value }))} />
      <InsightSelect compact label={t('insights.model')} value={search.model} onChange={model => update({ model })}
        options={[{ id: '', label: t('usage.insights.modelAll') }, ...facetValues(displayData?.facets.models, search.model).map(id => ({ id, label: name(id) }))]} />
      {(search.source || search.model || search.project) && <Button variant="tertiary" size="sm" className="pressable-control !text-xs"
        onPress={() => update({ source: '', model: '', project: '' })}>{t('insights.clear')}</Button>}
    </InsightFilters>
    {error && <div className="panel-arrival flex items-center gap-3" role="status"><p className="text-sm text-danger">{t('insights.error')}</p><Button size="sm" variant="secondary" className="pressable-control" onPress={retry}>{t('insights.retry')}</Button></div>}
    {stale && <p role="status" className="text-sm text-warning">{t('usage.activity.staleReading')} {previousScope}</p>}
    {loading && !displayData && <div role="status" aria-label={t('insights.loading')} className="space-y-4"><div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4"><Skeleton className="h-28 rounded-2xl sm:col-span-2" /><Skeleton className="h-28 rounded-2xl" /><Skeleton className="h-28 rounded-2xl" /></div><div className="grid min-w-0 gap-4 lg:grid-cols-2"><Skeleton className="h-64 rounded-2xl" /><Skeleton className="h-64 rounded-2xl" /></div><Skeleton className="h-72 rounded-2xl" /></div>}
    {displayData && !displayData.sampleCount && <div className="panel-arrival rounded-2xl bg-surface p-10 text-center" role="status"><p className="font-medium">{t('insights.emptyPerformance')}</p><p className="mt-2 text-sm text-muted">{t('insights.emptyPerformanceHint')}</p></div>}
    {displayData && displayData.sampleCount > 0 && <div className="relative min-w-0 space-y-5">
      <DashboardRangeSyncOverlay visible={loading} />
      <div className={`grid gap-3 transition-opacity duration-[var(--motion-feedback)] motion-reduce:transition-none sm:grid-cols-2 xl:grid-cols-4 ${loading ? 'opacity-70' : ''}`}>
        <section className="rounded-2xl bg-surface p-5 sm:col-span-2">
          <h2 className="text-sm text-muted">{t('insights.ttft')}</h2>
          <dl className="mt-2 grid grid-cols-2 gap-3 divide-x divide-separator">
            <div><dt className="text-xs text-muted">P50</dt><dd className="metric-reading mt-1 text-2xl font-semibold tabular-nums">{latency(displayData.summary.ttftP50Ms)}</dd></div>
            <div className="ps-3"><dt className="text-xs text-muted">P95</dt><dd className="metric-reading mt-1 text-2xl font-semibold tabular-nums">{latency(displayData.summary.ttftP95Ms)}</dd></div>
          </dl>
          <p className="mt-1 text-xs text-muted">{count(displayData.summary.ttftSampleCount)}</p>
        </section>
        {[[t('insights.speed'), speed(displayData.summary.tokensPerSecond), count(displayData.summary.speedSampleCount)], [t('insights.sessions'), number(displayData.summary.sessionCount), `${displayData.range.fromDate} – ${displayData.range.toDate}`]].map(([title, value, detail]) => <div key={title} className="rounded-2xl bg-surface p-5"><p className="text-sm text-muted">{title}</p><p className="metric-reading mt-2 text-2xl font-semibold tabular-nums">{value}</p><p className="mt-1 text-xs text-muted">{detail}</p></div>)}
      </div>
      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <PerformanceTrend report={displayData} kind="latency" /><PerformanceTrend report={displayData} kind="speed" />
      </div>
      <section className="min-w-0 space-y-3"><div className="flex flex-wrap items-end justify-between gap-3"><div className="flex items-center gap-1"><h2 className="text-lg font-semibold">{t('insights.compare')}</h2>{search.groupBy === 'model' && <HelpPopover title={t('insights.compare')}><p>{t('insights.compareHint')}</p></HelpPopover>}</div><InsightSelect label={t('insights.group')} value={search.groupBy} options={(['model', 'source', 'project'] as const).map(id => ({ id, label: groupLabel(id) }))} onChange={groupBy => update({ groupBy: groupBy as PerformanceGroup })} /></div>
        {search.compare.length > 0 && <div className="chip-arrival flex flex-wrap items-center gap-2"><span className="text-xs text-muted">{t('insights.selectedModels', { count: search.compare.length })}</span><Button size="sm" variant="tertiary" className="pressable-control" onPress={() => update({ sample: search.sample, compare: [] })}>{t('insights.clearComparison')}</Button></div>}
        {applied.compare.length > 0 && (displayData.comparison ? <div className="panel-arrival grid min-w-0 gap-4 lg:grid-cols-2"><PerformanceTrend report={displayData} kind="latency" compare /><PerformanceTrend report={displayData} kind="speed" compare /></div> : <p className="text-sm text-muted" role="status">{t('insights.comparisonUnavailable')}</p>)}
        <Table><Table.ScrollContainer><Table.Content aria-label={t('insights.compare')} sortDescriptor={{ column: search.sort, direction: search.direction }} onSortChange={sort => update({ sample: search.sample, sort: sort.column as PerformanceSort, direction: sort.direction })}>
          <Table.Header>{search.groupBy === 'model' && <Table.Column>{t('insights.plot')}</Table.Column>}{([['label', groupLabel(search.groupBy)], ['ttftP50Ms', t('insights.ttft50')], ['ttftP95Ms', t('insights.ttft95')], ['tokensPerSecond', t('insights.speed')]] as const).map(([id, label]) => <Table.Column key={id} id={id} isRowHeader={id === 'label'} allowsSorting>{({ sortDirection }) => <Table.SortableColumnHeader sortDirection={sortDirection}>{label}</Table.SortableColumnHeader>}</Table.Column>)}</Table.Header>
          <Table.Body renderEmptyState={groupsMatch ? undefined : () => <span className="text-xs text-muted">{t(loading ? 'insights.loading' : 'insights.error')}</span>}>{groupsMatch ? groups.map(row => {
            const limitReached = !search.compare.includes(row.label) && search.compare.length >= 4;
            const checkControl = <Checkbox aria-label={t('insights.plotModel', { model: row.label })} isSelected={search.compare.includes(row.label)} isDisabled={displayData.comparisonUnsupported || limitReached} onChange={selected => update({ sample: search.sample, compare: selected ? [...search.compare, row.label] : search.compare.filter(model => model !== row.label) })}><Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control></Checkbox.Content></Checkbox>;
            return <Table.Row key={row.label} id={row.label}>
            {search.groupBy === 'model' && <Table.Cell>{limitReached && !displayData.comparisonUnsupported ? <Tooltip><Tooltip.Trigger render={props => <span {...props} className="inline-flex">{checkControl}</span>} /><Tooltip.Content>{t('insights.compareHint')}</Tooltip.Content></Tooltip> : checkControl}</Table.Cell>}
            <Table.Cell className="max-w-72 break-words"><button type="button" disabled={stale} className="disabled:text-muted min-h-9 text-left text-accent underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-accent" aria-label={t('insights.viewSamples', { name: search.groupBy === 'source' ? sourceLabel(row.label) : name(row.label) })} onClick={() => selectGroup(row.label)}>{search.groupBy === 'source' ? sourceLabel(row.label) : name(row.label)}</button></Table.Cell>
            <Table.Cell className="whitespace-nowrap tabular-nums">{latency(row.ttftP50Ms)}<span className="block text-xs text-muted">{count(row.ttftSampleCount)}</span></Table.Cell><Table.Cell className="whitespace-nowrap tabular-nums">{latency(row.ttftP95Ms)}</Table.Cell><Table.Cell className="whitespace-nowrap tabular-nums">{speed(row.tokensPerSecond)}<span className="block text-xs text-muted">{count(row.speedSampleCount)}</span></Table.Cell>
          </Table.Row>;
          }) : []}</Table.Body>
        </Table.Content></Table.ScrollContainer></Table>
      </section>
      <section ref={latest} tabIndex={-1} className="min-w-0 space-y-3 scroll-mt-4"><div className="flex flex-wrap items-center gap-2"><h2 className="text-lg font-semibold">{t('insights.latest')}</h2><HelpPopover title={t('insights.latest')}><p>{t('insights.latestHelp')}</p></HelpPopover>
        {search.sample && <Button size="sm" variant="secondary" className="max-w-full" onPress={() => update({ sample: undefined })} aria-label={t('usage.activity.removeFilter', { label: search.sample })}><span className="truncate">{search.groupBy === 'source' ? sourceLabel(search.sample) : name(search.sample)}</span> ×</Button>}
      </div>
      {drilled && sampleState.error && <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-danger">{t('insights.error')}<Button size="sm" variant="secondary" onPress={sampleState.retry}>{t('insights.retry')}</Button></div>}
      {samples ? <Table><Table.ScrollContainer data-performance-samples className="max-h-96"><Table.Content aria-label={t('insights.latest')}><Table.Header><Table.Column isRowHeader>{t('insights.session')}</Table.Column><Table.Column>{t('insights.model')}</Table.Column><Table.Column>{t('insights.time')}</Table.Column><Table.Column>{t('insights.ttft')}</Table.Column><Table.Column>{t('insights.speed')}</Table.Column></Table.Header><Table.Body renderEmptyState={() => t('insights.noMetric')}>{samples.samples.map(row => <Table.Row key={JSON.stringify([row.source, row.sessionId, row.id])}><Table.Cell><Link className="block max-w-64 truncate text-accent underline-offset-4 hover:underline" to="/sessions" search={parseSessionPageSearch({ sessionSource: row.source, sessionId: row.sessionId, performanceReturn: search })}>{row.sessionTitle || t('usage.activity.untitledSession')}</Link><span className="text-xs text-muted">{sourceLabel(row.source)} · {name(row.project)}</span></Table.Cell><Table.Cell className="max-w-48 break-words">{name(row.model)}</Table.Cell><Table.Cell className="whitespace-nowrap text-xs">{new Intl.DateTimeFormat(i18n.resolvedLanguage, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(row.timestamp))}</Table.Cell><Table.Cell className="whitespace-nowrap tabular-nums">{latency(row.ttftMs)}</Table.Cell><Table.Cell className="whitespace-nowrap tabular-nums">{speed(row.tokensPerSecond)}</Table.Cell></Table.Row>)}</Table.Body></Table.Content></Table.ScrollContainer></Table> : !error && !sampleState.error && <p role="status">{t('insights.loading')}</p>}
      </section>
    </div>}
  </div>;
}
