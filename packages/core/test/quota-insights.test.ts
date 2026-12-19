import test from 'node:test';
import assert from 'node:assert/strict';
import { planSubscriptions, summarizeCycles } from '../src/quota/shared/quota-insights.js';
import { DEFAULT_QUOTA_PREFERENCES, type QuotaProviderState, type QuotaSample } from '../src/quota/shared/quota.js';
import { QuotaManager } from '../src/quota/readers/quota-manager.js';
import { markQuotaEvidence, markQuotaIdentity } from '../src/quota/readers/quota-identity.js';
import { analyzeQuota, normalizeQuotaSnapshot } from '../src/quota/shared/quota-analysis.js';

const now = 1800000000, day = 86400, accountRef = 'a'.repeat(64), service = 'codex';
const cycle = (i: number, usedPercent: number): QuotaSample[] => [3600, 120].map((gap, pos) => ({
  at: now - 100 - day * i - gap, resetsAt: now - 100 - day * i, usedPercent: pos ? usedPercent : 0,
  accountRef, service, durationSeconds: day,
}));
const summarize = (history: QuotaSample[]) => summarizeCycles(history, now, accountRef, service, day);
const history = [2,1,0].flatMap(i => cycle(i, 20));
test('only comparable completed cycles with end coverage support idle analysis', () => {
  const stats = summarize(history);
  assert.equal(stats.completed, 3); assert.equal(stats.averageUsed, 20); assert.equal(stats.low, 3);
  assert.equal(stats.recent[0].reset, now - 100);
  for (const patch of [{ accountRef: undefined }, { accountRef: 'b'.repeat(64) }, { service: 'other' }, { durationSeconds: 3600 }, { at: now - 3000 }]) {
    const incomplete = summarize([history[0 + 4], { ...history[5], ...patch }]);
    assert.equal(incomplete.completed, 0); assert.equal(incomplete.averageUsed, null);
  }
  assert.equal(summarize([{ ...history[4], usedPercent: 90 }, history[5]]).completed, 0);
  assert.equal(summarize(cycle(-1, 100)).completed, 0);
  assert.equal(summarize(cycle(0, 0)).averageUsed, 0);
});
function provider(id: string, ref: string, usedPercent: number): QuotaProviderState {
  const p = normalizeQuotaSnapshot('codex', 'Codex', { fetchedAt: now, status: 'ready',
    windows: [{ id: 'account:604800', label: 'week', durationSeconds: 7 * day, usedPercent, resetsAt: now + 2 * day }] });
  return { ...p, id, providerId: 'codex', provenance: { source: 'native', observer: 'test', identityVerified: true, accountRef: ref, observedAt: now } };
}
test('duplicate accounts, stale observations, unknown fees and separate service pools stay distinct', () => {
  const a = provider('codex', accountRef, 20), b = provider('codex@second', 'b'.repeat(64), 50);
  a.windows[0].cycles = summarize(history);
  const plans = planSubscriptions([a, { ...a, id: 'codex@alias' }, b, { ...b, stale: true, id: 'stale' }],
    { ['codex:' + accountRef]: 0 }, now);
  assert.equal(plans.plans.length, 2); assert.equal(plans.priced, 1); assert.equal(plans.monthlyTotal, 0);
  assert.equal(plans.plans[0].canPrioritize, true); assert.equal(plans.plans[0].windows[0].perDay, 40);
  assert.equal(plans.plans[0].review, true); assert.equal(plans.plans[1].fee, null);
  assert.equal(planSubscriptions([a], {}, now).monthlyTotal, null);
  assert.equal(planSubscriptions([a], {}, now + 1801).plans.length, 0);
  assert.equal(planSubscriptions([{ ...a, windows: [{ ...a.windows[0], timeKind: 'expiry' }] }], {}, now).plans.length, 0);
  assert.equal(planSubscriptions([{ ...a, provenance: { ...a.provenance!, source: 'omp' } }], {}, now).plans.length, 0);
  b.windows[0].id = 'feature:other:604800';
  assert.equal(planSubscriptions([a,b], {}, now).plans[0].canPrioritize, false);
});
test('live manager retains verified per-account history and drops it on identity change', async () => {
  let time = now, user = 'first';
  const manager = new QuotaManager({ now: () => time, monotonic: () => time * 1000,
    readers: [{ id: 'codex', label: 'Codex', interval: 180, read: async () => markQuotaEvidence(
      markQuotaIdentity({ status: 'ready', fetchedAt: time, fiveHour: { usedPercent: 15, resetsAt: time < now + 600 ? now + 600 : now + 18600 } }, user),
      { source: 'native', observer: 'test', observedAt: time, identityVerified: true }, { service: 'openai', accountId: user }) }],
    store: { preferences: structuredClone(DEFAULT_QUOTA_PREFERENCES), history: {}, notice: null, saveHistory: async () => {}, savePreferences: async () => {} },
    notify: () => {} });
  for (const offset of [0, 500, 900]) { time = now + offset; await manager.refresh('manual'); }
  assert.equal(manager.getState().providers[0].windows[0].cycles?.completed, 1);
  user = 'second'; time += 300;
  await manager.refresh('manual');
  assert.equal(manager.getState().providers[0].windows[0].cycles?.completed, 0);
});

test('next-day budget reserves the remaining workdays and learns the observed weekday mix', () => {
  const friday = Date.parse('2026-10-16T00:00:00Z') / 1000;
  const window = { id: 'weekly', label: 'week', usedPercent: 40, durationSeconds: 7 * day, resetsAt: friday + 4 * day };
  assert.equal(analyzeQuota(window, [], friday, 'workdays', 'UTC').nextDayBudget, 30);
  assert.equal(analyzeQuota(window, [], friday, 'automatic', 'UTC').nextDayBudget, undefined);
  const samples: QuotaSample[] = [];
  for (let i = 21; i > 0; i--) {
    const at = friday - i * day;
    const usedPercent = i % 7 === 0 ? 30 : i % 7 === 4 ? 10 : 0;
    samples.push({ at, usedPercent: 0, resetsAt: at + day }, { at: at + 600, usedPercent, resetsAt: at + day });
  }
  const plan = analyzeQuota(window, samples, friday, 'automatic', 'UTC');
  assert.equal(plan.paceBasis, 'automatic');
  assert.equal(plan.nextDayBudget, 45);
});

test('cross-service alternatives require spare capacity and forecasts respect the earlier reset', () => {
  const a = provider('codex', accountRef, 12);
  a.windows[0].cycles = summarize(history);
  const b = provider('claude', 'b'.repeat(64), 77);
  b.providerId = 'claude';
  b.windows[0].id = 'weekly';
  b.analyses.weekly = { etaAt: now + 3600, trend: [], paceBasis: 'uniform', paceDifference: null };
  assert.deepEqual(planSubscriptions([a, b], {}, now).alternatives.map(p => p.id), ['codex']);
  b.windows.push({ id: 'five-hour', label: '5h', durationSeconds: 18000, usedPercent: 88, resetsAt: now + 900 });
  assert.deepEqual(planSubscriptions([a, b], {}, now).alternatives, []);
  b.windows[1].usedPercent = 100;
  a.windows[0].cycles = summarize(cycle(0, 15));
  assert.deepEqual(planSubscriptions([a, b], {}, now).alternatives, []);
});
