import type { QuotaProviderState, QuotaSample, QuotaWindow } from './quota.js';
import { distinctQuotaAllowances, quotaForecasts } from './quota-presentation.js';

const DAY = 86400;
export interface CycleSummary {
  completed: number;
  excluded: number;
  averageUsed: number | null;
  low: number;
  exhausted: number;
  recent: { reset: number; lastAt: number; used: number }[];
}

/** A last observation is not a final invoice. Keep only observed ends of independently reset windows. */
export function summarizeCycles(samples: readonly QuotaSample[], now: number, account: string, service: string, duration: number | null): CycleSummary {
  const cycles = new Map<number, { last: QuotaSample; count: number; inconsistent: boolean }>();
  for (const sample of samples) {
    const reset = sample.resetsAt;
    if (!reset || reset > now || sample.at >= reset || sample.at < now - 90 * DAY || sample.at > now
      || !Number.isFinite(sample.usedPercent) || sample.usedPercent < 0 || sample.usedPercent > 100) continue;
    const conflict = sample.accountRef !== account || sample.service !== service || !duration
      || sample.durationSeconds !== duration || sample.at < reset - duration;
    const cycle = cycles.get(reset);
    if (!cycle) cycles.set(reset, { last: sample, count: 1, inconsistent: conflict });
    else if (sample.at > cycle.last.at) {
      cycle.inconsistent ||= conflict || sample.usedPercent < cycle.last.usedPercent;
      cycle.last = sample;
      cycle.count++;
    } else if (sample.at !== cycle.last.at || sample.usedPercent !== cycle.last.usedPercent || conflict) cycle.inconsistent = true;
  }
  const eligible: CycleSummary['recent'] = [];
  const ordered = [...cycles.keys()].sort((a, b) => b - a);
  for (const [i, reset] of ordered.entries()) {
    const { last, count, inconsistent } = cycles.get(reset)!;
    if (!duration || inconsistent || count < 2 || reset - last.at > Math.min(1800, duration / 10)) continue;
    // Close reset timestamps can be corrections of the same cycle, not independent samples.
    if (ordered[i - 1] - reset < duration - 60 || reset - ordered[i + 1] < duration - 60) continue;
    eligible.push({ reset, lastAt: last.at, used: last.usedPercent });
  }
  return { completed: eligible.length, excluded: cycles.size - eligible.length,
    averageUsed: eligible.length ? eligible.reduce((sum, cycle) => sum + cycle.used, 0) / eligible.length : null,
    low: eligible.filter(cycle => cycle.used < 30).length,
    exhausted: eligible.filter(cycle => cycle.used >= 100).length, recent: eligible.slice(0, 6) };
}

export interface AllowancePlan {
  window: QuotaWindow;
  remaining: number;
  perDay: number | null;
  nextDayBudget: number | null;
  risk: boolean;
  pace: number | null;
  basis: 'automatic' | 'workdays' | 'uniform';
  underused: boolean;
}
export interface SubscriptionPlan {
  id: string;
  service: string;
  label: string;
  plan: string | null;
  account: string | null;
  fee: number | null;
  windows: AllowancePlan[];
  canPrioritize: boolean;
  review: boolean;
}

export function planSubscriptions(providers: QuotaProviderState[], monthlyUsd: Record<string, number>, now: number) {
  const active = providers.filter(p => p.status === 'ready' && !p.stale && !p.diagnostic?.code && p.provenance?.source !== 'omp'
    && p.fetchedAt !== null && p.fetchedAt >= now - 1800 && p.fetchedAt <= now + 60);
  const plans: SubscriptionPlan[] = [];
  const comparable = new Map<string, { plan: SubscriptionPlan; remaining: number }[]>();
  for (const p of distinctQuotaAllowances(active)) {
    const service = p.providerId ?? p.id.split('@')[0];
    const proof = p.provenance;
    const account = proof?.identityVerified && proof.source === 'native' && proof.accountRef && /^[a-f0-9]{64}$/.test(proof.accountRef)
      ? service + ':' + proof.accountRef : null;
    const forecasts = quotaForecasts(service, p.windows, p.analyses, now);
    const windows: AllowancePlan[] = [];
    for (const window of p.windows) {
      if (window.analysisEligible === false || window.timeKind === 'expiry' || window.balance || window.unit === 'USD' || service === 'deepseek'
        || !Number.isFinite(window.usedPercent) || window.usedPercent < 0 || window.usedPercent > 100
        || !window.resetsAt || window.resetsAt <= now) continue;
      const remaining = 100 - window.usedPercent;
      const seconds = window.resetsAt - now, duration = window.durationSeconds;
      const analysis = p.analyses[window.id], history = window.cycles;
      windows.push({ window, remaining,
        nextDayBudget: account && seconds > DAY ? analysis?.nextDayBudget ?? null : null,
        perDay: duration && seconds > DAY && seconds <= duration ? remaining * DAY / seconds : null,
        risk: remaining === 0 || !!account && forecasts.has(window.id),
        basis: analysis?.paceBasis ?? 'uniform',
        pace: account ? analysis?.paceDifference ?? null : null,
        underused: !!(account && history && history.completed >= 3 && history.low === history.completed) });
    }
    if (!windows.length) continue;
    const plan = { id: p.id, service, label: p.profileLabel && !p.label.includes(p.profileLabel) ? p.label + ' · ' + p.profileLabel : p.label, plan: p.planLabel, account,
      fee: account ? monthlyUsd[account] ?? null : null, windows, canPrioritize: false,
      review: windows.length === p.windows.length && windows.every(w => w.underused && !w.risk && w.remaining > 70) };
    plans.push(plan);
    if (!account) continue;
    const shared = windows.filter(({window}) => service === 'codex' ? /^account:\d+$/.test(window.id)
      : service === 'claude' && ['five-hour', 'weekly', 'seven-day'].includes(window.id));
    if (!shared.length || service === 'claude' && (!shared.some(w => w.window.id === 'five-hour') || !shared.some(w => w.window.id !== 'five-hour'))) continue;
    const scopes = p.windows.filter(w => service === 'codex' ? /^account:\d+$/.test(w.id) : ['five-hour', 'weekly', 'seven-day'].includes(w.id));
    if (scopes.length !== shared.length) continue;
    const key = JSON.stringify([service, shared.map(w => w.window.id).sort()]);
    const candidates = comparable.get(key) ?? [];
    candidates.push({ plan, remaining: Math.min(...shared.map(w => w.remaining)) }); comparable.set(key, candidates);
  }
  for (const candidates of comparable.values()) {
    candidates.sort((a, b) => b.remaining - a.remaining);
    if (candidates.length > 1 && candidates[0].remaining > candidates[1].remaining && !candidates[0].plan.windows.some(w => w.risk)) {
      candidates[0].plan.canPrioritize = true;
    }
  }
  // Separate services do not share units. Suggest compatible work only when the alternate
  // has spare capacity across all its observed pools and recurring low use.
  const overloaded = new Set(plans.filter(p => p.account && p.windows.some(w => w.risk)).map(p => p.service));
  const alternatives = plans.filter(p => p.review && !overloaded.has(p.service) && overloaded.size > 0);
  const priced = plans.filter(p => p.fee !== null);
  return { plans, alternatives, excluded: providers.length - plans.length, priced: priced.length,
    reviewFees: priced.some(p => p.review) ? priced.reduce((sum, p) => sum + (p.review ? p.fee! : 0), 0) : null,
    monthlyTotal: priced.length ? priced.reduce((sum, plan) => sum + plan.fee!, 0) : null };
}
