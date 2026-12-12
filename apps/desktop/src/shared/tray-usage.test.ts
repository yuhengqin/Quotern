import assert from 'node:assert/strict';
import test from 'node:test';
import { formatTrayUsage, isTrayUsageMode } from './tray-usage';

test('native tray follows display preferences and distinguishes missing values', () => {
  const usage = { todayTokens: 3684765, todayCostUsd: 0.004 };
  assert.equal(formatTrayUsage(usage, 'both', 'localized', 'zh-CN'), '368.5万 Token · <$0.01');
  assert.equal(formatTrayUsage(usage, 'both', 'international', 'zh-CN'), '3.7M Token · <$0.01');
  for (const todayTokens of [-10, NaN, Infinity, null]) assert.equal(formatTrayUsage({ todayTokens }, 'tokens'), '—');
  for (const [todayTokens, text] of [[1000, '1K'], [1500, '1.5K'], [25000, '25K'], [1200000, '1.2M'], [1e9, '1B']] as const) {
    assert.equal(formatTrayUsage({ todayTokens }, 'tokens'), text + ' Token');
  }
});

test('formats tray usage with cost and tokens', () => {
  // Empty or zero
  assert.equal(formatTrayUsage({}), '— · —');
  assert.equal(formatTrayUsage({ todayCostUsd: 0, todayTokens: 0 }), '0 Token · $0');

  // Normal positive cost
  assert.equal(formatTrayUsage({ todayCostUsd: 1.25, todayTokens: 45000 }), '45K Token · $1.25');
  assert.equal(formatTrayUsage({ todayCostUsd: 12.8, todayTokens: 100000 }), '100K Token · $12.8');

  // Sub-cent cost
  assert.equal(formatTrayUsage({ todayCostUsd: 0.004, todayTokens: 500 }), '500 Token · <$0.01');

  assert.equal(formatTrayUsage({ todayCostUsd: 0.004, todayTokens: 500, todayUnpricedTokens: 250 }), '500 Token · > $0');
  assert.equal(formatTrayUsage({ todayCostUsd: 0, todayTokens: 500, todayUnpricedTokens: 500 }), '500 Token · —');
  assert.equal(formatTrayUsage({ todayCostUsd: 0, todayTokens: 500, todayUnpricedTokens: 250 }), '500 Token · ≥ $0');

  // Free model (cost 0, but tokens > 0)
  assert.equal(formatTrayUsage({ todayCostUsd: 0, todayTokens: 45200 }), '45.2K Token · $0');
  assert.equal(formatTrayUsage({ todayCostUsd: 0, todayTokens: 800 }), '800 Token · $0');
});

test('formats each tray display mode', () => {
  const summary = { todayTokens: 8500000, todayCostUsd: 5.46 };
  assert.equal(formatTrayUsage(summary), '8.5M Token · $5.46');
  assert.equal(formatTrayUsage(summary, 'both'), '8.5M Token · $5.46');
  assert.equal(formatTrayUsage(summary, 'tokens'), '8.5M Token');
  assert.equal(formatTrayUsage(summary, 'cost'), '$5.46');
  assert.equal(formatTrayUsage({ todayTokens: 800, todayCostUsd: 0 }, 'cost'), '$0');
  assert.equal(formatTrayUsage({ todayTokens: 800, todayCostUsd: 0.004 }, 'cost'), '<$0.01');
  assert.equal(isTrayUsageMode('both'), true);
  assert.equal(isTrayUsageMode('tokens'), true);
  assert.equal(isTrayUsageMode('cost'), true);
  assert.equal(isTrayUsageMode('quota'), true);
  assert.equal(isTrayUsageMode('other'), false);
  assert.equal(isTrayUsageMode(null), false);
});
