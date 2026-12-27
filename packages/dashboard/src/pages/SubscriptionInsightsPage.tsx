import { rememberSessionReturnScroll, useSessionReturnScroll } from '../lib/session-return-scroll';
import { useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { Button, Input, Skeleton } from '@heroui/react';
import { Gauge } from 'lucide-react';
import type { SubscriptionUsage } from 'quotern-core';
import { planSubscriptions, type AllowancePlan, type SubscriptionPlan } from 'quotern-core/quota/shared/quota-insights';
import { normalizeLocale } from 'quotern-i18n';
import { localizeQuotaWindowLabel } from 'quotern-i18n/quota';
import { useTranslation } from 'quotern-i18n/react';
import { useQuotaState } from '@/hooks/useQuotaState';
import { request } from '@/lib/api';
import { HelpPopover } from '../components/HelpPopover';
import { useCachedRangeQuery } from '../hooks/useCachedRangeQuery';
import { useTokenUnitMode } from '../hooks/useTokenUnitMode';
import { loadNotes, saveError, saveNotes } from '../lib/analysis-notes';
import { parseSessionPageSearch } from '../lib/session-page';
import { formatPct, formatTokens, formatUsd } from '../lib/format';
import '../i18n/insights-messages';

const usagePath = '/functions/tud-subscription-usage';
const loadUsage = () => request<SubscriptionUsage>(usagePath, { signal: AbortSignal.timeout(30_000) });
type Notes = Awaited<ReturnType<typeof loadNotes>>;

function MonthlyFee({ plan, revision, saved }: { plan: SubscriptionPlan; revision: number; saved(notes: Notes): void }) {
  const { t, i18n } = useTranslation();
  const [draft, setDraft] = useState<{ price: string; revision: number }>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  if (!plan.account) return <span className="text-xs text-muted">{t('analysis.unverified')}</span>;
  if (!draft) return <Button size="sm" variant="secondary" className="pressable-control"
    onPress={() => { setError(''); setDraft({ revision, price: String(plan.fee ?? '') }); }}>
    {plan.fee === null ? t('analysis.addFee') : t('analysis.fee', { value: formatUsd(plan.fee, i18n.resolvedLanguage) })}
  </Button>;
  return <form className="flex flex-wrap items-end gap-2" onSubmit={async event => {
    event.preventDefault();
    if (saving || !plan.account) return;
    setSaving(true); setError('');
    try {
      const result = await saveNotes({ revision: draft.revision, action: 'price', account: plan.account, usd: draft.price === '' ? null : Number(draft.price) });
      saved(result); setDraft(undefined);
    } catch (cause) { setError(saveError(cause)); }
    finally { setSaving(false); }
  }}>
    <label className="grid gap-1 text-xs text-muted">{t('analysis.price')}<Input className="w-32" type="number" min={0} max={1000000} step="0.01" autoFocus value={draft.price} onChange={e => setDraft({ ...draft, price: e.target.value })} /></label>
    <Button type="submit" className="pressable-control" size="sm" isPending={saving} isDisabled={draft.price === '' && plan.fee === null}>{t(draft.price === '' ? 'analysis.clearPrice' : 'analysis.save')}</Button>
    <Button type="button" className="pressable-control" size="sm" variant="tertiary" isDisabled={saving} onPress={() => setDraft(undefined)}>{t('analysis.cancel')}</Button>
    {error && <p role="alert" className="w-full text-xs text-danger">{t(error)}</p>}
  </form>;
}

function Allowance({ plan, item }: { plan: SubscriptionPlan; item: AllowancePlan }) {
  const { t, i18n } = useTranslation();
  const locale = normalizeLocale(i18n.resolvedLanguage);
  const clock = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const date = (seconds: number) => clock.format(new Date(seconds * 1000));
  const { window: pool, pace, basis, remaining, risk, perDay } = item;
  const history = plan.account ? pool.cycles : undefined;
  const title = localizeQuotaWindowLabel(locale, plan.service, pool);
  return <section className="min-w-0 space-y-2 py-4 first:pt-0 last:pb-0">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h3 className="text-sm font-medium [overflow-wrap:anywhere]">{[pool.groupLabel, title].filter(Boolean).join(' · ')}</h3>
      <span className="text-sm tabular-nums">{t('analysis.remaining', { value: formatPct(remaining) })}</span>
    </div>
    <div aria-hidden className="h-1.5 overflow-hidden rounded-full bg-surface-tertiary">
      <div className={'h-full rounded-full ' + (risk ? 'bg-danger' : 'bg-accent')} style={{ width: remaining + '%' }} />
    </div>
    <div className="flex flex-wrap justify-between gap-2 text-xs text-muted">
      <span>{t('analysis.reset', { time: date(pool.resetsAt!) })}</span>
      {item.nextDayBudget !== null
        ? <span>{t('analysis.budget', { value: formatPct(item.nextDayBudget), basis: t('analysis.' + basis) })}</span>
        : perDay !== null && <span>{t('analysis.daily', { value: formatPct(perDay) })}</span>}
    </div>
    {risk && <p className="text-sm text-danger">{t(remaining === 0 ? 'analysis.emptyPool' : 'analysis.risk')}</p>}
    {pace !== null && pace !== 0 && <p className="text-xs text-muted">{t('analysis.' + basis)} · {t(pace > 0 ? 'analysis.slow' : 'analysis.fast', { count: Math.abs(pace) })}</p>}
    {history && history.averageUsed !== null ? <details className="text-xs">
      <summary className="cursor-pointer rounded py-1 leading-5 text-accent focus-visible:outline-2">
        {t('analysis.history', { count: history.completed, used: formatPct(history.averageUsed), idle: formatPct(100 - history.averageUsed) })}
      </summary>
      <div className="mt-1 space-y-2 rounded-xl bg-surface-secondary p-3">
        <p>{t('analysis.frequency', { low: history.low, exhausted: history.exhausted, excluded: history.excluded })}</p>
        {history.recent.map(cycle => <div key={cycle.reset} className="flex flex-wrap justify-between gap-x-2 text-muted">
          <span>{t('analysis.reset', { time: date(cycle.reset) })}</span>
          <span>{date(cycle.lastAt)} · {t('analysis.used', { value: formatPct(cycle.used) })}</span>
        </div>)}
      </div>
    </details> : plan.account && <p className="text-xs text-muted">{t('analysis.notEnough')}</p>}
  </section>;
}

export function SubscriptionInsightsPage() {
  const { t, i18n } = useTranslation();
  const { state, error } = useQuotaState();
  const [mode] = useTokenUnitMode();
  const [now, setNow] = useState(() => Date.now() / 1000);
  const [local, setLocal] = useState<Notes>();
  const notes = useCachedRangeQuery('analysis-notes', 'analysis-notes', loadNotes, true);
  const usage = useCachedRangeQuery(usagePath, usagePath, loadUsage, state?.providers.some(p => !!p.provenance?.identityVerified) ?? false);
  useEffect(() => {
    const tick = () => setNow(Date.now() / 1000);
    const timer = window.setInterval(tick, 30_000);
    window.addEventListener('focus', tick);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', tick); };
  }, []);
  const current = local && (!notes.data || local.revision > notes.data.revision) ? local : notes.data;
  const { plans, alternatives, excluded, priced, monthlyTotal, reviewFees } = planSubscriptions(state?.providers ?? [], current?.monthlyUsd ?? {}, now);
  useSessionReturnScroll('subscriptions', Boolean(usage.data && current && state));
  const money = (value: number | null) => formatUsd(value, i18n.resolvedLanguage);
  const ranges = usage.data?.range;
  const candidates = plans.filter(p => p.canPrioritize);
  const review = plans.filter(p => p.review);
  return <div className="min-w-0 space-y-5 pb-6">
    <header><div className="flex items-center gap-2"><Gauge className="size-6 text-accent" aria-hidden />
      <h1 className="text-2xl font-semibold tracking-tight">{t('analysis.quota')}</h1>
      <HelpPopover title={t('insights.basis')} showTitle><p>{t('analysis.quotaHelp')}</p></HelpPopover>
    </div></header>
    {error && <p role="alert" className="text-sm text-danger">{t(error)}</p>}
    {(notes.error || usage.error) && <div className="flex items-center gap-2 text-sm text-danger" role="alert">
      {t(notes.error ? 'analysis.feeError' : 'analysis.usageError')}
      <Button className="pressable-control" size="sm" variant="secondary" onPress={() => { notes.retry(); usage.retry(); }}>{t('insights.retry')}</Button>
    </div>}
    {local && <p role="status" className="text-sm text-success">{t('analysis.saved')}</p>}
    {!state && !error && <Skeleton className="h-52 rounded-2xl" aria-label={t('insights.loading')} />}
    {state && !plans.length && <p className="rounded-2xl bg-surface p-10 text-center text-sm" role="status">{t('analysis.noPlans')}</p>}
    {plans.length > 0 && <>
      <section className="flex flex-wrap items-center gap-x-10 gap-y-4 rounded-2xl bg-surface p-5">
        <div><h2 className="text-xs text-muted">{t('analysis.total', { count: priced, total: plans.length })}</h2>
          <p className="mt-1 text-2xl font-semibold tabular-nums">{money(monthlyTotal)}</p></div>
        <div className="min-w-48 flex-1 space-y-1.5 text-sm [overflow-wrap:anywhere]">
          {candidates.length > 0 && <p>{t('analysis.priority', { accounts: candidates.map(p => p.label).join(', ') })}</p>}
          {alternatives.length > 0 && <p>{t('analysis.alternate', { accounts: alternatives.map(p => p.label).join(', ') })}</p>}
          {review.length > 0 && <p>{t('analysis.review', { accounts: review.map(p => p.label).join(', ') })} {reviewFees !== null && t('analysis.reviewFees', { value: money(reviewFees) })}</p>}
          {plans.some(p => p.windows.some(w => w.risk)) && !candidates.length && !alternatives.length && <p>{t('analysis.defer')}</p>}
          {excluded > 0 && <p className="text-xs text-muted">{t('analysis.excluded', { count: excluded })}</p>}
        </div>
      </section>
      <div className={'grid items-start gap-4 ' + (plans.length > 1 ? 'lg:grid-cols-2' : '')}>
        {plans.map(plan => {
          const row = plan.account ? usage.data?.usage.find(r => r.accountRef === plan.account!.split(':')[1]) : undefined;
          return <article key={plan.account ?? plan.id} className="min-w-0 space-y-4 rounded-2xl bg-surface p-5">
            <header className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 [overflow-wrap:anywhere]"><h2 className="font-semibold">{plan.label}</h2>
                {plan.plan && <p className="text-xs text-muted">{plan.plan}</p>}</div>
              {current && <MonthlyFee plan={plan} revision={current.revision} saved={result => { setLocal(result); notes.retry(); }} />}
            </header>
            {row && <div className="space-y-1 rounded-xl bg-surface-secondary px-3 py-2 text-sm">
              <Link className="rounded text-xs text-accent hover:underline focus-visible:outline-2" to="/sessions"
                onClick={() => rememberSessionReturnScroll('subscriptions')}
                search={parseSessionPageSearch({ days: 30, start: ranges?.fromDate, end: ranges?.toDate,
                  group: JSON.stringify([row.service, 'subscription', row.accountRef]), subscriptionReturn: true })}>
                {t('analysis.observed')} {ranges?.fromDate} – {ranges?.toDate}
              </Link>
              <p className="tabular-nums">{formatTokens(row.tokens, mode, i18n.resolvedLanguage)} Token
                {row.sessions !== null && ' · ' + t('analysis.members', { count: row.sessions })}
                {row.costUsd !== null && ' · ' + t('analysis.' + row.costKind, { value: money(row.costUsd) })}</p>
              {plan.fee !== null && plan.fee > 0 && row.costKind === 'estimated' && row.costUsd !== null &&
                <p className="text-xs text-muted">{t('analysis.equivalent', { ratio: new Intl.NumberFormat(i18n.resolvedLanguage, { maximumFractionDigits: 2 }).format(row.costUsd / plan.fee) })}</p>}
            </div>}
            {plan.account && usage.data && !row && <p className="text-xs text-muted">{t('analysis.noMatch')}</p>}
            <div className="divide-y divide-separator">{plan.windows.map(item => <Allowance key={item.window.id} plan={plan} item={item} />)}</div>
          </article>;
        })}
      </div>
    </>}
  </div>;
}
