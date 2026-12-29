import { scrollSection, useSectionVisit } from '../hooks/useSectionHistory';
import { useEffect, useLayoutEffect, useMemo } from 'react';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Button } from '@heroui/react';
import { ArrowLeft } from 'lucide-react';
import { useTranslation } from 'quotern-i18n/react';
import { PageFilterBar } from '../components/PageFilterBar';
import { usePageFilters } from '../hooks/usePageFilters';
import { sessionActivityFacets } from '../lib/session-activity';
import { HelpPopover } from '../components/HelpPopover';
import { FocusedSession, SessionAttributionSummary, SessionBrowser, SessionCoverageNote } from '../components/SessionActivityPanel';
import { useSessionActivity } from '../hooks/useSessionActivity';
import { useSessionList } from '@/hooks/useSessionList';
import { useRollingDayRange } from '@/hooks/useRollingDayRange';
import type { SessionListPage } from 'quotern-core';
import { isCliBackend } from '@/lib/api';
import { isDemoMode } from '@/lib/demo-runtime';
import { DEFAULT_STATS_TIMEZONE } from '../lib/stats-timezone';
import { sourceLabel } from '../lib/tokens';
import type { DashboardDateRange } from 'quotern-core/dashboard-range';
import { parseSessionPageSearch, sessionTimePatch, sessionAttributionKey, sessionPageRows, sessionTimeRangeControl, updateSessionPageSearch, type SessionPageSearch } from '../lib/session-page';
import '../i18n/insights-messages';

const backClass = '-ml-2 mb-3 inline-flex min-h-10 items-center gap-1.5 rounded-lg px-2 py-2 text-xs text-muted hover:bg-surface-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-accent';

function SessionBackLink({ search }: { search: SessionPageSearch }) {
  const { t } = useTranslation();
  const arrow = <ArrowLeft size={14} aria-hidden />;
  if (search.taskReturn) return <Link to="/tasks" search={search.taskReturn} resetScroll={false} className={backClass}>{arrow}{t('analysis.back')}</Link>;
  if (search.subscriptionReturn) return <Link to="/subscriptions" resetScroll={false} className={backClass}>{arrow}{t('analysis.backQuota')}</Link>;
  if (search.performanceReturn) return <Link to="/performance" search={search.performanceReturn} resetScroll={false} className={backClass}>{arrow}{t('insights.backToPerformance')}</Link>;
  return null;
}

export function SessionsPage() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const rawSearch = useSearch({ strict: false });
  const demo = isDemoMode();
  const search = useMemo(() => parseSessionPageSearch(rawSearch, { firstPageOnly: demo }), [rawSearch, demo]);
  useEffect(() => {
    if (!demo) return;
    const requested = parseSessionPageSearch(rawSearch);
    if (requested.page === search.page && requested.pageSize === search.pageSize) return;
    void navigate({ to: '/sessions', search: previous => parseSessionPageSearch(previous, { firstPageOnly: true }), replace: true, resetScroll: false });
  }, [demo, navigate, rawSearch, search]);
  const rollingRange = useRollingDayRange(search.range === 'last-24-hours');
  const dateRange = useMemo<DashboardDateRange | null>(() => rollingRange ?? (search.start && search.end ? {
    start: search.start, end: search.end, fromTime: search.fromTime, toTime: search.toTime,
  } : null), [rollingRange, search.start, search.end, search.fromTime, search.toTime]);
  const timeControl = sessionTimeRangeControl(search);
  const local = isCliBackend();
  const target = search.sessionSource && search.sessionId ? { source: search.sessionSource, sessionId: search.sessionId, period: search.sessionPeriod } : undefined;
  const focused = useSessionActivity(search.days, null, dateRange, search.scopeSources, local && Boolean(target), target);
  const list = useSessionList(search, dateRange, local && !target);
  const { data, error, retry } = target ? focused : list;
  const applied = target ? search : list.applied ?? search;
  const boundLabel = (time: string | undefined, date: string | undefined) => time
    ? new Date(time).toLocaleString(i18n.resolvedLanguage, { dateStyle: 'short', timeStyle: 'short', timeZone: DEFAULT_STATS_TIMEZONE })
    : date;
  const previousScope = data && !target && !list.currentData ? [
    boundLabel(data.range?.fromTime, data.range?.fromDate ?? applied.start),
    boundLabel(data.range?.toTime, data.range?.toDate ?? applied.end), ...applied.scopeSources.map(sourceLabel), ...applied.sources.map(sourceLabel),
    applied.project, applied.model, applied.q,
  ].filter(Boolean).join(' · ') : '';
  const pageData = data && 'pagination' in data && 'facets' in data ? data as SessionListPage : undefined;
  const rows = useMemo(() => data ? pageData ? data.sessions : sessionPageRows(data, applied.group) : [], [data, pageData, applied.group]);
  const group = data?.billing.find(row => sessionAttributionKey(row) === applied.group);
  const update = (patch: Partial<SessionPageSearch>) => {
    void navigate({ to: '/sessions', search: previous => parseSessionPageSearch({ ...updateSessionPageSearch(parseSessionPageSearch(previous), patch) }, { firstPageOnly: demo }), replace: !('page' in patch), resetScroll: false });
  };
  // A drill-down may constrain the list independently of its editable filters.
  const editableScope = search.scopeSources.length > 0 && !search.group && !search.sources.length;
  const filters = usePageFilters({
    time: timeControl, sources: editableScope ? search.scopeSources : search.sources,
    project: search.project, q: search.q, model: search.model ?? '',
  }, ({ time, sources, ...fields }) => update({
    ...fields, ...(time ? sessionTimePatch(time) : {}),
    ...(sources ? (editableScope ? { scopeSources: sources } : { sources }) : {}),
  }));
  const facets = useMemo(() => pageData?.facets ?? sessionActivityFacets(rows, search.q, search.sources, search.project),
    [pageData, rows, search.q, search.sources, search.project]);
  const projects = useMemo(() => [...facets.projects].sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)),
    [facets.projects]);
  const models = useMemo(() => pageData?.facets.models ?? [...new Set(rows.flatMap(row =>
    row.modelNames ?? row.models?.map(model => model.model) ?? [row.model]))].filter(model => model !== 'unknown').sort(), [pageData, rows]);

  useSectionVisit('/sessions', search, Boolean(list.currentData) && !list.loading);
  // Desktop notifications may focus a session without resetting the router scroll.
  useLayoutEffect(() => {
    if (search.sessionFocus) scrollSection({ top: 0 });
  }, [search.sessionFocus]);

  return <div className="session-page min-w-0 pb-6">
    <header className="min-w-0">
      <SessionBackLink search={search} />
      <h1 className="sr-only">{t('usage.activity.pageTitle')}</h1>
      {!target && !editableScope && search.scopeSources.length > 0 && <Button size="sm" variant="tertiary" className="mb-3 max-w-full text-xs" onPress={() => update({ scopeSources: [], sources: [] })} aria-label={t('usage.filter.clearAgents')}>
        <span className="truncate">{t('usage.activity.overviewScope', { sources: new Intl.ListFormat(i18n.resolvedLanguage).format(search.scopeSources.map(sourceLabel)) })}</span> ×
      </Button>}
    </header>
    {target ? <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
      <p className="text-xs text-muted">{t(search.performanceReturn ? 'insights.performanceTarget' : target.period ? 'usage.detail.selectedRange' : 'usage.activity.notificationTarget')} · {sourceLabel(target.source)}</p>
      <Button size="sm" variant="tertiary" onPress={() => update({ sessionSource: undefined, sessionId: undefined })}>{t('usage.activity.allSessions')}</Button>
    </div> : <div className="mb-5" role="group" aria-label={t('usage.activity.filters')}>
      <PageFilterBar filters={filters} agents={facets.sources.map(({ value, count }) => ({ source: value, count }))}
        agentRange={editableScope && local ? { days: search.days, dateRange, sessionFilters: search } : undefined}
        searchField={{ label: t('usage.activity.search'), placeholder: t('usage.activity.searchPlaceholder') }}
        projects={projects} models={models.map(id => ({ id, label: id }))} />
    </div>}
    {!local ? <p role="status" className="py-8 text-sm text-muted">{t('usage.activity.localOnly')}</p> : <>
      {error && <div className="mb-4 flex flex-wrap items-center gap-2"><p role="status" className="text-xs text-warning">{t('usage.activity.readError')} {data ? t('usage.activity.staleReading') : t('usage.activity.unavailable')} {previousScope}</p><Button size="sm" variant="secondary" onPress={retry}>{t('usage.detail.retry')}</Button></div>}
      {!error && previousScope && <p className="mb-3 text-xs text-muted" role="status">{t('usage.activity.staleReading')} {previousScope}</p>}
      {search.group && <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-surface-secondary px-4 py-3 text-xs">
        <div className="flex min-w-0 items-center gap-1">
          <p className="font-medium">{t('usage.activity.relatedSessions')}{group && <> · <SessionAttributionSummary row={group} /></>}</p>
          <HelpPopover title={t('usage.activity.relatedSessions')}><p>{t('usage.activity.relatedSessionNote')}</p></HelpPopover>
        </div>
        <Button size="sm" variant="tertiary" onPress={() => update({ group: undefined })}>{t('usage.activity.allSessions')}</Button>
      </div>}
      {!data ? !error && <p role="status" className="py-12 text-center text-sm text-muted">{t('usage.activity.loading')}</p> : <>
        {target ? <FocusedSession rows={rows} source={target.source} sessionId={target.sessionId} focusKey={search.sessionFocus} range={data.range} /> : <SessionBrowser rows={rows} availableSessions={data.sessions} usage={search.group ? undefined : data} value={search} applied={applied} stale={!list.currentData} exportDisabled={Boolean(error) || filters.search.searchQuery !== search.q} onChange={update} range={data.range} pageData={pageData} loading={list.loading} onExport={list.exportCsv} onNormalizePage={list.currentData ? page => { void navigate({ to: '/sessions', search: previous => ({ ...parseSessionPageSearch(previous), page }), replace: true, resetScroll: false }); } : undefined} />}
        <SessionCoverageNote snapshot={data} />
      </>}
    </>}
  </div>;
}
