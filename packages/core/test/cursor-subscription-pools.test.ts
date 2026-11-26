import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isCursorWeeklyIncludedUsage,
  mapCursorGrokBotUsage,
  mapCursorPeriodUsage,
} from '../src/quota/shared/cursor-subscription.js';
import { fetchCursorSubscription } from '../src/quota/readers/cursor-subscription.js';
import { normalizeQuotaSnapshot } from '../src/quota/shared/quota-analysis.js';

test('Cursor weekly included usage detection and period mapping', () => {
  assert.equal(isCursorWeeklyIncludedUsage({ planInfo: { includedUsagePeriod: 'INCLUDED_USAGE_PERIOD_WEEKLY' } }), true);
  assert.equal(isCursorWeeklyIncludedUsage({ included_usage_period: 2 }), true);
  assert.equal(isCursorWeeklyIncludedUsage({ includedUsagePeriod: 'weekly' }), true);
  assert.equal(isCursorWeeklyIncludedUsage({ includedUsagePeriod: 'monthly' }), false);

  assert.deepEqual(mapCursorPeriodUsage({
    billingCycleStart: '2026-10-01T00:00:00Z',
    billingCycleEnd: '2026-10-08T00:00:00Z',
    planUsage: { totalPercentUsed: 38.5 },
  }), {
    usedPercent: 38.5,
    startsAt: 1_790_812_800,
    resetsAt: 1_791_417_600,
  });
});

test('Cursor Grok Bot pool distinguishes included reset vs active trial vs absent entitlement', () => {
  const now = Date.parse('2026-10-01T00:00:00Z');
  assert.equal(mapCursorGrokBotUsage({ usagePercent: 0 }, now), null);
  assert.deepEqual(mapCursorGrokBotUsage({
    hasNonZeroIncludedLimit: true,
    usagePercent: 40,
    nextResetTimestampUtc: '2026-10-08T00:00:00Z',
  }, now), {
    usedPercent: 40,
    resetsAt: 1_791_417_600,
  });
  assert.deepEqual(mapCursorGrokBotUsage({
    includedLimitZero: true,
    usagePercent: 15,
    sandTrialExpiresAt: '2026-10-10T00:00:00Z',
  }, now), {
    usedPercent: 15,
    resetsAt: null,
    expiresAt: 1_791_590_400,
  });
});

test('fetchCursorSubscription applies weekly period usage and attaches optional Grok Bot pool', async () => {
  const snapshot = await fetchCursorSubscription(
    { userId: 'user_test', token: 'token_test' },
    async (input) => {
      const url = String(input);
      if (url.endsWith('/api/usage-summary')) {
        return Response.json({
          membershipType: 'premium',
          individualUsage: { plan: { autoPercentUsed: 0, apiPercentUsed: 0 } },
        });
      }
      if (url.endsWith('/api/dashboard/get-plan-info')) {
        return Response.json({ planInfo: { includedUsagePeriod: 'INCLUDED_USAGE_PERIOD_WEEKLY' } });
      }
      if (url.endsWith('/api/dashboard/get-current-period-usage')) {
        return Response.json({
          billingCycleEnd: '2026-10-08T00:00:00Z',
          planUsage: { totalPercentUsed: 62 },
        });
      }
      if (url.endsWith('/api/dashboard/get-sand-usage-status')) {
        return Response.json({
          hasNonZeroIncludedLimit: true,
          usagePercent: 25,
          nextResetTimestampUtc: '2026-10-08T00:00:00Z',
        });
      }
      return new Response('', { status: 404 });
    },
  );
  assert.equal(snapshot.status, 'ready');
  assert.equal(snapshot.planLabel, 'Premium');
  assert.equal(snapshot.cursorModels, null);
  assert.equal(snapshot.otherModels, null);
  assert.equal(snapshot.plan?.usedPercent, 62);
  assert.equal(snapshot.grokBot?.usedPercent, 25);

  const normalized = normalizeQuotaSnapshot('cursor', 'Cursor', snapshot);
  assert.deepEqual(normalized.windows.map(w => [w.id, w.usedPercent]), [
    ['grokBot', 25],
    ['plan', 62],
  ]);
});

test('normalizeQuotaSnapshot projects Trae USD/credits amounts and Grok Bot trial expiry', () => {
  const traeGlobal = normalizeQuotaSnapshot('trae-global', 'Trae Global', {
    status: 'ready',
    planLabel: 'Pro',
    limits: [{
      id: '0-basic',
      label: '基础额度',
      usedPercent: 25,
      resetsAt: 1_800_000_000,
      amounts: { used: 12.5, total: 50, unit: 'USD' },
    }],
  });
  assert.equal(traeGlobal.windows[0]?.valueText, '$37.50 / $50.00');
  assert.equal(traeGlobal.windows[0]?.unit, 'USD');
  assert.equal(traeGlobal.windows[0]?.used, 12.5);
  assert.equal(traeGlobal.windows[0]?.limit, 50);

  const traeCn = normalizeQuotaSnapshot('trae-cn', 'Trae CN', {
    status: 'ready',
    planLabel: 'Free',
    limits: [
      { id: 'cn-0', label: '基础积分', usedPercent: 20, resetsAt: 1_800_000_000, amounts: { used: 120, total: 600, unit: 'credits' } },
      { id: 'cn-1', label: '额外积分', usedPercent: 0, resetsAt: null, unlimited: true, amounts: { used: 10, unit: 'credits' } },
    ],
  });
  assert.equal(traeCn.planLabel, 'Free');
  assert.equal(traeCn.windows[0]?.unit, 'credits');
  assert.equal(traeCn.details[0]?.valueKind, 'unlimited');

  const grokTrial = normalizeQuotaSnapshot('grokbot', 'Grok Bot', {
    status: 'ready',
    weekly: { usedPercent: 10, resetsAt: null, expiresAt: 1_800_000_000 },
  });
  assert.equal(grokTrial.windows[0]?.label, '试用');
  assert.equal(grokTrial.windows[0]?.timeKind, 'expiry');
  assert.equal(grokTrial.windows[0]?.resetsAt, 1_800_000_000);
  assert.equal(grokTrial.windows[0]?.analysisEligible, false);
});
