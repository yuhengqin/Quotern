import { rememberSessionReturnScroll, useSessionReturnScroll } from '../lib/session-return-scroll';
import { useCallback, useMemo, useState } from 'react';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Button, Checkbox, Input, Skeleton } from '@heroui/react';
import { ChevronDown, ListChecks } from 'lucide-react';
import type { DevelopmentTask, TaskMember, TaskReport, TaskReview } from 'quotern-core';
import { formatDashboardDateRange } from 'quotern-core/dashboard-range';
import { useTranslation } from 'quotern-i18n/react';
import { request } from '@/lib/api';
import { HelpPopover } from '../components/HelpPopover';
import { InsightSelect } from '../components/InsightSelect';
import { useCachedRangeQuery } from '../hooks/useCachedRangeQuery';
import { useTokenUnitMode } from '../hooks/useTokenUnitMode';
import { saveError, saveNotes } from '../lib/analysis-notes';
import { formatTokens, formatUsd } from '../lib/format';
import { formatSessionDuration } from '../lib/session-metric-format';
import { createSessionDetailSearch, parseSessionPageSearch } from '../lib/session-page';
import { parseTaskSearch, taskQuery, type TaskSearch } from '../lib/task-page';
import { sourceLabel } from '../lib/tokens';
import '../i18n/insights-messages';

const nameOf = (task: DevelopmentTask) => task.review?.name || task.members.find(m => m.ref === task.id)?.title
  || task.members[0].title || task.members[0].project + ' · ' + task.members[0].sessionId.slice(0, 12);
const distinct = (items: string[]) => [...new Set(items)];
const lower = (n: number | null, partial: boolean) => n === null ? '—' : (partial ? '≥' : '') + n;
const refsOf = (tasks: DevelopmentTask[]) => distinct(tasks.flatMap(task => task.review?.members ?? task.members.map(m => m.ref)));
const child = (m: TaskMember) => m.relation === 'subagent' || m.relation === 'dispatch';

function useTaskFormat() {
  const { t, i18n } = useTranslation();
  const [mode] = useTokenUnitMode();
  const locale = i18n.resolvedLanguage;
  const time = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const tokens = (n: number | null, partial = false) => n == null ? '—' : (partial ? '≥' : '') + formatTokens(n, mode, locale);
  const cost = (item: DevelopmentTask | TaskMember) => {
    const estimated = ('members' in item ? item.members : [item]).some(m => ['estimated', 'mixed'].includes(m.costKind));
    return (estimated ? '≈' : '') + formatUsd(item.costUsd, locale, { lowerBound: item.costIncomplete });
  };
  const metrics = (task: DevelopmentTask) => {
    const executions = task.members.flatMap(m => m.execution ? [m.execution] : []);
    const effort = executions.length ? (executions.length < task.members.length ? '≥' : '')
      + (executions.some(e => e.estimated) ? '≈' : '') + formatSessionDuration(executions.reduce((s, e) => s + e.seconds, 0)) : '—';
    const children = task.members.filter(child);
    const known = children.filter(m => m.tokens !== null);
    const childCosts = children.filter(m => m.costUsd !== null);
    const delegated = { ...task, members: children,
      costUsd: childCosts.length || !children.length ? childCosts.reduce((s, m) => s + m.costUsd!, 0) : null,
      costIncomplete: children.some(m => m.costIncomplete) };
    const partial = task.signalCoverage < task.members.length;
    return [
      ['sessions', task.members.length], ['tokens', tokens(task.tokens, task.tokensIncomplete)],
      ['cost', cost(task)], ['duration', formatSessionDuration(task.elapsedSeconds)],
      ['effort', effort], ['children', children.length], ['childTokens', tokens(known.length || !children.length ? known.reduce((s, m) => s + m.tokens!, 0) : null, known.length < children.length)],
      ['childCost', cost(delegated)],
      ['retries', lower(task.retries, partial)], ['compactions', lower(task.compactions, partial)], ['errors', lower(task.errors, partial)],
      ['reworkCount', task.review?.rework ?? '—'], ['tests', t('analysis.' + (task.review?.tests ?? 'unknown'))],
      ['acceptance', t('analysis.' + (task.review?.acceptance ?? 'unknown'))],
    ] as const;
  };
  return { t, tokens, cost, metrics, date: (stamp: string) => time.format(new Date(stamp)) };
}

type Edit = { tasks: DevelopmentTask[]; revision: number };
function TaskEditor({ edit, cancel, saved }: { edit: Edit; cancel(): void; saved(): void }) {
  const { t } = useTranslation();
  const { tasks, revision } = edit;
  const current = tasks.find(task => task.review)?.review;
  const [name, setName] = useState(() => (current?.name ?? nameOf(tasks[0])).slice(0, 120));
  const [members, setMembers] = useState(() => refsOf(tasks));
  const [commits, setCommits] = useState(current?.commits.join(', ') ?? '');
  const [tests, setTests] = useState<TaskReview['tests']>(current?.tests ?? 'unknown');
  const [acceptance, setAcceptance] = useState<TaskReview['acceptance']>(current?.acceptance ?? 'unknown');
  const [rework, setRework] = useState(String(current?.rework ?? ''));
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const options = (keys: string[]) => keys.map(id => ({ id, label: t('analysis.' + id) }));
  const rows = tasks.flatMap(task => task.members);
  const hidden = refsOf(tasks).length - rows.length;
  async function submit(remove: boolean) {
    if (saving) return;
    const hashes = distinct(commits.toLowerCase().split(/[\s,，]+/).filter(Boolean));
    if (!remove && (hashes.length > 32 || hashes.some(h => !/^[0-9a-f]{7,64}$/.test(h)))) {
      setError('analysis.invalidCommit'); return;
    }
    setSaving(true); setError('');
    try {
      await saveNotes(remove && current ? { revision, action: 'ungroup', id: current.id }
        : { revision, action: 'task', review: { id: current?.id ?? '', name: name.trim(), members,
          commits: hashes, tests, acceptance, rework: rework === '' ? null : Number(rework) } });
      saved();
    } catch (cause) { setError(saveError(cause)); setSaving(false); }
  }
  return <form className="space-y-4 rounded-2xl bg-surface p-5" onSubmit={e => { e.preventDefault(); void submit(false); }}>
    <h2 className="font-semibold">{t('analysis.edit')}</h2>
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="grid gap-1 text-xs text-muted">{t('analysis.name')}<Input required maxLength={120} value={name} onChange={e => setName(e.target.value)} /></label>
      <label className="grid gap-1 text-xs text-muted">{t('analysis.commits')}<Input value={commits} onChange={e => setCommits(e.target.value)} /></label>
    </div>
    <div className="flex flex-wrap items-end gap-3">
      <InsightSelect label={t('analysis.tests')} value={tests} options={options(['unknown','passed','failed'])} onChange={v => setTests(v as TaskReview['tests'])} />
      <InsightSelect label={t('analysis.acceptance')} value={acceptance} options={options(['unknown','accepted','rework'])} onChange={v => setAcceptance(v as TaskReview['acceptance'])} />
      <label className="grid gap-1 text-xs text-muted">{t('analysis.reworkCount')}<Input type="number" min={0} max={9999} step={1} value={rework} onChange={e => setRework(e.target.value)} /></label>
    </div>
    <fieldset className="max-h-64 space-y-2 overflow-auto">
      <legend className="pb-2 text-sm">{t('analysis.include')}</legend>
      {rows.map(m => <Checkbox key={m.ref} isSelected={members.includes(m.ref)} onChange={on => setMembers(list => on ? [...list, m.ref] : list.filter(ref => ref !== m.ref))}>
        <Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control><span className="text-sm [overflow-wrap:anywhere]">{sourceLabel(m.source)} · {m.title || m.sessionId} · {m.project}</span></Checkbox.Content>
      </Checkbox>)}
    </fieldset>
    {hidden > 0 && <p className="text-xs text-muted">{t('analysis.hidden', { count: hidden })}</p>}
    {error && <p role="alert" className="text-sm text-danger">{t(error)}</p>}
    <div className="flex flex-wrap items-center gap-2">
      <Button type="submit" className="pressable-control" size="sm" isPending={saving} isDisabled={removing || !name.trim() || !members.length || members.length > 256}>{t('analysis.save')}</Button>
      <Button type="button" variant="secondary" size="sm" className="pressable-control" isDisabled={saving} onPress={() => removing ? setRemoving(false) : cancel()}>{t('analysis.cancel')}</Button>
      {current && <Button type="button" size="sm" variant="danger-soft" className="pressable-control" isDisabled={saving} onPress={() => removing ? void submit(true) : setRemoving(true)}>{t(removing ? 'analysis.confirmRemove' : 'analysis.ungroup')}</Button>}
      {removing && <p className="text-sm text-danger">{t('analysis.removeHelp')}</p>}
    </div>
  </form>;
}

function TaskTimeline({ task, search, range }: { task: DevelopmentTask; search: TaskSearch; range: TaskReport['range'] }) {
  const { t, date, tokens, cost, metrics } = useTaskFormat();
  const start = Date.parse(task.first), span = Date.parse(task.last) - start;
  return <div className="space-y-4 border-t border-separator p-4 sm:px-5">
    <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3 lg:grid-cols-5">
      {metrics(task).slice(4).map(([key, value]) => <div key={key}><dt className="text-xs text-muted">{t('analysis.' + key)}</dt><dd className="mt-1 tabular-nums">{value}</dd></div>)}
    </dl>
    {!!task.review?.commits.length && <p className="text-xs [overflow-wrap:anywhere]">{t('analysis.commits')} · {task.review.commits.join(', ')}</p>}
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h3 className="text-sm font-medium">{t('analysis.timeline')}</h3>
      <span className="text-xs text-muted">{t('analysis.coverage', { count: task.signalCoverage, total: task.members.length })}</span>
    </div>
    <ol className="divide-y divide-separator">
      {task.members.map(m => {
        const target = createSessionDetailSearch(m, range);
        const detail = target.sessionId ? target : parseSessionPageSearch({ ...target, sources: [m.source], q: m.sessionId });
        return <li key={m.ref} className="space-y-2 py-3 text-xs">
          <div className="flex flex-wrap justify-between gap-2">
            <Link to="/sessions" search={{ ...detail, taskReturn: search }} onClick={() => rememberSessionReturnScroll(search)} className="min-w-0 rounded text-sm font-medium text-accent [overflow-wrap:anywhere] hover:underline focus-visible:outline-2">{sourceLabel(m.source)} · {m.title || m.sessionId}</Link>
            <span className="tabular-nums">{tokens(m.tokens)} Token · {cost(m)}
              {m.execution && ' · ' + (m.execution.estimated ? '≈' : '') + formatSessionDuration(m.execution.seconds)}</span>
          </div>
          <p className="text-muted [overflow-wrap:anywhere]">{[t(m.relation === 'conflict' ? 'analysis.conflictLink' : 'analysis.' + m.relation), m.project, ...m.models, date(m.first) + ' – ' + date(m.last)].join(' · ')}</p>
          {span > 0 && <div aria-hidden className="relative h-1.5 overflow-hidden rounded-full bg-surface-tertiary">
            <div className="absolute inset-y-0 min-w-1 rounded-full bg-accent" style={{ left: 'min(calc(100% - 4px), ' + (Date.parse(m.first) - start) / span * 100 + '%)', width: (Date.parse(m.last) - Date.parse(m.first)) / span * 100 + '%' }} />
          </div>}
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted">
            {(['edits', 'retries', 'compactions', 'errors'] as const).map(key => <span key={key}>{t('analysis.' + key)} {lower(m[key], !m.complete)}</span>)}
            {m.commits.map(hash => <code key={hash} className="[overflow-wrap:anywhere]">Git {hash}</code>)}
            {m.tests.map((test, i) => <span key={i} className={test.passed ? 'text-success' : 'text-danger'}>{date(test.at)} · {t('analysis.testRun')} {t(test.passed ? 'analysis.passed' : 'analysis.failed')}</span>)}
          </div>
        </li>;
      })}
    </ol>
  </div>;
}

function TaskComparison({ tasks }: { tasks: DevelopmentTask[] }) {
  const { t, metrics } = useTaskFormat();
  const columns = tasks.map(metrics);
  return <div className="overflow-x-auto">
    <table className="w-full text-left text-sm tabular-nums">
      <thead><tr><th scope="col" className="py-2 pr-4">{t('analysis.compare')}</th>{tasks.map(task => <th key={task.id} scope="col" className="min-w-36 max-w-64 px-2 py-2 align-top [overflow-wrap:anywhere]">{nameOf(task)}</th>)}</tr></thead>
      <tbody>{columns[0].map(([key], i) => <tr key={key} className="border-t border-separator">
        <th scope="row" className="whitespace-nowrap py-1.5 pr-4 font-normal text-muted">{t('analysis.' + key)}</th>
        {columns.map((col, j) => <td key={tasks[j].id} className="px-2">{col[i][1]}</td>)}
      </tr>)}</tbody>
    </table>
  </div>;
}

export function TasksPage() {
  const { t, tokens, cost, date } = useTaskFormat();
  const navigate = useNavigate();
  const raw = useSearch({ strict: false });
  const search = useMemo(() => parseTaskSearch(raw), [raw]);
  const query = taskQuery(search);
  const load = useCallback(() => request<TaskReport>(query, { signal: AbortSignal.timeout(30_000) }), [query]);
  const { data, error, loading, retry } = useCachedRangeQuery(query, query, load, true);
  useSessionReturnScroll(search, Boolean(data) && !loading);
  const [selection, setSelection] = useState<Edit>();
  const [edit, setEdit] = useState<Edit>();
  const [saved, setSaved] = useState(false);
  const selected = selection && (!data || selection.revision === data.revision)
    ? selection.tasks.map(task => data?.tasks.find(row => row.id === task.id) ?? task) : [];
  const canGroup = selected.filter(task => task.review).length <= 1 && refsOf(selected).length <= 256;
  function update(change: Partial<TaskSearch>) {
    if (!('open' in change || 'page' in change || 'sort' in change)) setSelection(undefined);
    setSaved(false);
    void navigate({ to: '/tasks', search: parseTaskSearch({ ...search, open: undefined, page: 'open' in change ? search.page : 1, ...change }),
      resetScroll: 'page' in change, replace: !('page' in change) });
  }
  const options = (keys: string[]) => keys.map(id => ({ id, label: t('analysis.' + id) }));
  const projects = distinct([...(data?.projects ?? []), ...(search.project ? [search.project] : [])]);
  const period = search.period;
  return <div className="min-w-0 space-y-5 pb-6">
    <header><div className="flex items-center gap-2"><ListChecks className="size-6 text-accent" aria-hidden />
      <h1 className="text-2xl font-semibold tracking-tight">{t('analysis.tasks')}</h1>
      <HelpPopover title={t('insights.basis')} showTitle><p>{t('analysis.taskHelp')}</p></HelpPopover>
    </div></header>
    <div className="flex flex-wrap items-end gap-3">
      <InsightSelect label={t('insights.period')} value={period ? 'period' : String(search.days)}
        options={[...(period ? [{ id: 'period', label: period.fromTime ? t('usage.range.last24Hours') : formatDashboardDateRange(period) }] : []),
          ...[1,7,30,90].map(days => ({ id: String(days), label: t('usage.range.lastDays', { count: days }) }))]}
        onChange={id => { if (id !== 'period') update({ days: Number(id), period: undefined }); }} />
      <InsightSelect label={t('insights.project')} value={search.project ?? ''} options={[{ id: '', label: t('insights.all') }, ...projects.map(id => ({ id, label: id }))]} onChange={project => update({ project })} />
      <InsightSelect label={t('analysis.sort')} value={search.sort} options={options(['recent', 'tokens', 'cost', 'duration'])} onChange={sort => update({ sort: sort as TaskSearch['sort'] })} />
      <form key={search.q} className="flex min-w-0 flex-[1_1_16rem] items-end gap-2" onSubmit={e => { e.preventDefault(); update({ q: String(new FormData(e.currentTarget).get('q') ?? '').trim() }); }}>
        <label className="grid min-w-36 flex-1 gap-1 text-xs text-muted">{t('analysis.searchHint')}<Input className="h-9 w-full" type="search" name="q" maxLength={256} defaultValue={search.q} /></label>
        <Button size="sm" type="submit" className="pressable-control h-9" variant="secondary">{t('analysis.search')}</Button>
      </form>
    </div>
    {(search.source || search.project || search.q) && <div className="flex flex-wrap items-center gap-2 text-sm">{search.source && search.source.split(',').map(sourceLabel).join(', ')}
      <Button variant="tertiary" size="sm" className="pressable-control" onPress={() => update({ source: '', project: '', q: '' })}>{t('insights.clear')}</Button>
    </div>}
    {error && <div className="flex items-center gap-3" role="alert"><p className="text-sm text-danger">{t('insights.error')}</p><Button size="sm" variant="secondary" className="pressable-control" onPress={retry}>{t('insights.retry')}</Button></div>}
    {saved && <p role="status" className="text-sm text-success">{t('analysis.saved')}</p>}
    {edit ? <TaskEditor edit={edit} cancel={() => setEdit(undefined)} saved={() => { setEdit(undefined); setSelection(undefined); setSaved(true); retry(); }} />
      : selected.length > 0 && <section className="space-y-3 rounded-2xl bg-surface p-5">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>{t('analysis.selected', { count: selected.length })}</span>
          <Button className="pressable-control" size="sm" isDisabled={!canGroup || !data} onPress={() => { setSaved(false); setEdit({ tasks: selected, revision: data!.revision }); }}>{t(selected.length > 1 ? 'analysis.merge' : 'analysis.edit')}</Button>
          <Button className="pressable-control" size="sm" variant="tertiary" onPress={() => setSelection(undefined)}>{t('insights.clearComparison')}</Button>
          {!canGroup && <span className="text-xs text-muted">{t('analysis.mergeLimit')}</span>}
        </div>
        {selected.length > 1 ? <TaskComparison tasks={selected} /> : <p className="truncate text-sm text-muted">{nameOf(selected[0])}</p>}
      </section>}
    {loading && !data && <div role="status" aria-label={t('insights.loading')} className="space-y-3">{[0,1,2].map(i => <Skeleton key={i} className="h-24 rounded-2xl" />)}</div>}
    {data && <>
      {(data.otherTokens > 0 || data.missingSources.length > 0 || data.tokenTotalMismatch) && <p className="text-sm text-warning">{t('analysis.incomplete')} {data.otherTokens > 0 && t('analysis.other', { value: tokens(data.otherTokens) })} {data.missingSources.map(sourceLabel).join(', ')}</p>}
      {!data.total ? <p className="rounded-2xl bg-surface p-10 text-center" role="status">{t('analysis.noTasks')}</p>
        : <div className="space-y-3" aria-busy={loading}>
          <p className="text-sm text-muted">{t('analysis.taskCount', { count: data.total })}</p>
          {data.tasks.map(task => {
            const open = task.id === search.open, checked = selected.some(item => item.id === task.id);
            return <article key={task.id} className="rounded-2xl bg-surface">
              <div className="flex items-center gap-3 px-4 sm:px-5">
                <Checkbox aria-label={t('analysis.select', { name: nameOf(task) })} isSelected={checked} isDisabled={!!edit || !checked && selected.length === 4}
                  onChange={on => setSelection({ revision: data.revision, tasks: on ? [...selected, task] : selected.filter(item => item.id !== task.id) })}>
                  <Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control></Checkbox.Content>
                </Checkbox>
                <button type="button" aria-expanded={open} onClick={() => update({ open: open ? undefined : task.id })}
                  className="pressable-control flex min-w-0 flex-1 items-center gap-3 rounded-xl py-4 text-left hover:text-accent focus-visible:outline-2 focus-visible:outline-accent">
                  <span className="flex min-w-0 flex-1 flex-col gap-2 md:flex-row md:items-center md:justify-between">
                    <span className="min-w-0 space-y-1">
                      <span className="block truncate text-sm font-semibold">{nameOf(task)}</span>
                      <span className="block truncate text-xs text-muted">{[date(task.last), ...distinct(task.members.map(m => m.project)), ...distinct(task.members.map(m => sourceLabel(m.source)))].join(' · ')}</span>
                    </span>
                    <span className="flex shrink-0 flex-wrap gap-x-4 gap-y-1 text-xs tabular-nums md:justify-end md:text-right">
                      <span>{t('analysis.members', { count: task.members.length })}</span>
                      <span className="md:min-w-24">{tokens(task.tokens, task.tokensIncomplete)} Token</span>
                      <span className="md:min-w-20">{cost(task)}</span>
                      <span className="md:min-w-16">{formatSessionDuration(task.elapsedSeconds)}</span>
                    </span>
                  </span>
                  <ChevronDown aria-hidden className={'size-4 shrink-0 text-muted ' + (open ? 'rotate-180' : '')} />
                </button>
              </div>
              {open && <TaskTimeline task={task} search={search} range={data.range} />}
            </article>;
          })}
          {data.pages > 1 && <div className="flex items-center justify-center gap-3 text-sm">
            <Button size="sm" variant="secondary" className="pressable-control" isDisabled={data.page === 1} onPress={() => update({ page: data.page - 1 })}>{t('analysis.prev')}</Button>
            {data.page} / {data.pages}
            <Button size="sm" variant="secondary" className="pressable-control" isDisabled={data.page === data.pages} onPress={() => update({ page: data.page + 1 })}>{t('analysis.next')}</Button>
          </div>}
        </div>}
    </>}
  </div>;
}
