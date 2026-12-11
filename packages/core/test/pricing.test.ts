import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import type { QueueBucket } from '../src/types.js';
import {
  applyRemotePricingOverlay,
  computeRowCost,
  getModelPricing,
  roundCostUsd,
  getPricingStatus,
  isModelPriced,
  loadCachedPricingOverlay,
  resetPricingRuntime,
  startPricingRefresh,
  validatePricingData,
  getRemotePricingOverlay,
} from '../src/pricing/index.js';
import { lookupPricing, lookupPricingStacked, type PricingData } from '../src/pricing/matcher.js';
import { pricingOverlayPath } from '../src/paths.js';

function makeRow(partial: Partial<QueueBucket> & Pick<QueueBucket, 'source' | 'model'>): QueueBucket {
  return {
    hour_start: '2026-07-09T10:00:00.000Z',
    project: 'unknown',
    input_tokens: 0,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
    conversation_count: 1,
    ...partial,
  };
}

describe('pricing runtime', { concurrency: false }, () => {
test.afterEach(() => {
  resetPricingRuntime();
});


test('getModelPricing resolves claude-opus-4-6 from pricing table', () => {
  const p = getModelPricing('claude-opus-4-6');
  assert.ok(p.input > 0);
  assert.ok(p.output > 0);
});

test('claude-fable-5 resolves to its own price, not the fuzzy claude catch-all', () => {
  const p = getModelPricing('claude-fable-5', { source: 'claude' });
  assert.equal(p.input, 10);
  assert.equal(p.output, 50);
  assert.equal(p.cache_read, 1);
  assert.equal(p.cache_write, 12.5);
});

test('claude-fable-5 with spaces normalizes and still avoids the catch-all', () => {
  const p = getModelPricing('Claude Fable 5', { source: 'claude' });
  assert.equal(p.input, 10);
  assert.equal(p.output, 50);
});

test('claude-fable-5-1 resolves its distinct cache-read price', () => {
  const p = getModelPricing('claude-fable-5-1', { source: 'claude' });
  assert.equal(p.input, 10);
  assert.equal(p.output, 50);
  assert.equal(p.cache_read, 0.25);
  assert.equal(p.cache_write, 12.5);
});

test('bare claude still falls through to the fuzzy catch-all', () => {
  const p = getModelPricing('claude', { source: 'claude' });
  assert.equal(p.input, 3);
  assert.equal(p.output, 15);
});

test('gpt-5-mini resolves to its own price, not the gpt-5 catch-all', () => {
  const p = getModelPricing('gpt-5-mini');
  assert.equal(p.input, 0.25);
  assert.equal(p.output, 2);
});

test('claude-sonnet-5 resolves to 2/10, not the sonnet-4-5 catch-all', () => {
  const p = getModelPricing('claude-sonnet-5');
  assert.equal(p.input, 2);
  assert.equal(p.output, 10);
});

test('claude-opus-4 resolves to its own price, not the claude-opus family rule', () => {
  const p = getModelPricing('claude-opus-4');
  assert.equal(p.input, 15);
  assert.equal(p.output, 75);
});

test('gemini-3.1-pro resolves to 2/12, not the gemini catch-all', () => {
  const p = getModelPricing('gemini-3.1-pro');
  assert.equal(p.input, 2);
  assert.equal(p.output, 12);
});

test('deepseek-v3.2 resolves to 0.28/0.42, not the deepseek-v3 rule', () => {
  const p = getModelPricing('deepseek-v3.2');
  assert.equal(p.input, 0.28);
  assert.equal(p.output, 0.42);
});

test('deepseek-flash resolves the current official V4.1 Flash price', () => {
  const p = getModelPricing('deepseek-flash');
  assert.equal(p.input, 0.15);
  assert.equal(p.output, 0.6);
  assert.equal(p.cache_read, 0.003);
});

test('qwen3.8-flash resolves current global and China-region prices', () => {
  const global = getModelPricing('alibaba/qwen3.8-flash');
  assert.equal(global.input, 0.113);
  assert.equal(global.output, 0.382);
  assert.equal(global.cache_read, 0.014);
  assert.equal(global.cache_write, 0.177);

  const china = getModelPricing('alibaba-cn/qwen3.8-flash');
  assert.equal(china.input, 0.11875);
  assert.equal(china.output, 0.40073);
  assert.equal(china.cache_read, 0.014844);
  assert.equal(china.cache_write, 0.185547);
});

test('grok-4.20 resolves to 1.25/2.5, not the grok-4 rule', () => {
  const p = getModelPricing('grok-4.20');
  assert.equal(p.input, 1.25);
  assert.equal(p.output, 2.5);
});

test('grok-4.7 resolves the current official xAI price', () => {
  const p = getModelPricing('grok-4.7');
  assert.equal(p.input, 2);
  assert.equal(p.output, 6);
  assert.equal(p.cache_read, 0.5);
});

test('Xiaomi/Mimo v2.6 series resolves to current official prices', () => {
  const flash = getModelPricing('mimo-v2.6-flash', { source: 'mimo' });
  assert.equal(flash.input, 0.14);
  assert.equal(flash.output, 0.28);
  assert.equal(flash.cache_read, 0.0028);

  const pro = getModelPricing('mimo-v2.6-pro', { source: 'mimo' });
  assert.equal(pro.input, 0.435);
  assert.equal(pro.output, 0.87);
  assert.equal(pro.cache_read, 0.0036);

  const ultra = getModelPricing('mimo-v2.6-pro-ultraspeed', { source: 'mimo' });
  assert.equal(ultra.input, 4.35);
  assert.equal(ultra.output, 8.7);
  assert.equal(ultra.cache_read, 0.036);
});

test('mimo-v2.6-pro-ultraspeed does not fall through to the v2-pro catch-all', () => {
  const p = getModelPricing('mimo-v2.6-pro-ultraspeed', { source: 'mimo' });
  // v2-pro is 0.435/0.87 — guard against the catch-all shadow regression
  assert.notEqual(p.input, 0.435);
  assert.notEqual(p.output, 0.87);
});

test('GLM 5.3 Flash and FlashX resolve current official-channel prices', () => {
  const flash = getModelPricing('glm-5.3-flash');
  assert.equal(flash.input, 0.15);
  assert.equal(flash.output, 0.5);
  assert.equal(flash.cache_read, 0.03);

  const flashx = getModelPricing('glm-5.3-flashx');
  assert.equal(flashx.input, 0.37);
  assert.equal(flashx.output, 1.25);
  assert.equal(flashx.cache_read, 0.075);
});

test('kimi-k2.7-code exact regional prices take priority over the kimi-k2 fuzzy rule', () => {
  const international = { input: 0.95, output: 4, cache_read: 0.19, cache_write: 0 };
  const china = { input: 0.9711, output: 4.0337, cache_read: 0.1942, cache_write: 0 };
  applyRemotePricingOverlay({
    exact: {
      'moonshotai/kimi-k2': { input: 0.6, output: 2.5 },
      'moonshotai/kimi-k2.7-code': international,
      'moonshotai-cn/kimi-k2.7-code': china,
    },
    fuzzy: [{ match: 'kimi-k2', ref: 'moonshotai/kimi-k2' }],
  });

  // Short IDs use the deterministic regional match; they do not imply international pricing.
  for (const [model, rates] of [
    ['kimi-k2.7-code', china],
    ['moonshotai/kimi-k2.7-code', international],
    ['moonshotai-cn/kimi-k2.7-code', china],
  ] as const) {
    assert.deepEqual(getModelPricing(model), rates, model);
  }
});

test('exact-derived match beats every fuzzy catch-all: each exact short name resolves to its own price or a same-name regional variant', () => {
  const data = JSON.parse(
    readFileSync(new URL('../src/pricing/pricing.json', import.meta.url), 'utf8'),
  ) as PricingData;
  const exact = data.exact;
  const shortOf = (k: string): string => (k.includes('/') ? k.slice(k.lastIndexOf('/') + 1) : k);
  const sameRates = (a: PricingData['exact'][string] | null, b: PricingData['exact'][string] | null): boolean =>
    !!a &&
    !!b &&
    a.input === b.input &&
    a.output === b.output &&
    (a.cache_read ?? 0) === (b.cache_read ?? 0) &&
    (a.cache_write ?? 0) === (b.cache_write ?? 0);

  const byShort = new Map<string, PricingData['exact'][string][]>();
  for (const k of Object.keys(exact)) {
    const s = shortOf(k).toLowerCase();
    const list = byShort.get(s) ?? [];
    list.push(exact[k]!);
    byShort.set(s, list);
  }

  const mismatches: string[] = [];
  for (const k of Object.keys(exact)) {
    const short = shortOf(k);
    const r = lookupPricing(short, data, null);
    if (!r.value) {
      mismatches.push(`${short}: unresolved`);
      continue;
    }
    const allowed = byShort.get(short.toLowerCase()) ?? [];
    if (!allowed.some((v) => sameRates(v, r.value))) {
      mismatches.push(
        `${short}: got ${JSON.stringify(r.value)} via ${r.source}, expected one of ${allowed
          .map((a) => JSON.stringify(a))
          .join(' | ')}`,
      );
    }
  }
  assert.equal(
    mismatches.length,
    0,
    `shadowed exact short names (${mismatches.length}):\n${mismatches.slice(0, 12).join('\n')}`,
  );
});

test('cursor gpt-5.5 reasoning tiers resolve to gpt-5.5, not the gpt-5 catch-all', () => {
  for (const m of ['gpt-5.5-extra-high', 'gpt-5.5-extra-high-fast', 'gpt-5.5-medium']) {
    const p = getModelPricing(m, { source: 'cursor' });
    assert.equal(p.input, 5, m);
    assert.equal(p.output, 30, m);
  }
});

test('cursor claude-4.6-opus reasoning tiers resolve to opus-4-6, not sonnet', () => {
  for (const m of ['claude-4.6-opus-high-thinking', 'claude-4.6-opus-medium-thinking']) {
    const p = getModelPricing(m, { source: 'cursor' });
    assert.equal(p.input, 5, m);
    assert.equal(p.output, 25, m);
  }
});

test('cursor gpt-5.6 sol/terra tiers resolve to their own model', () => {
  const sol = getModelPricing('gpt-5.6-sol-xhigh-fast', { source: 'cursor' });
  assert.equal(sol.input, 5);
  assert.equal(sol.output, 30);
  const terra = getModelPricing('gpt-5.6-terra-medium', { source: 'cursor' });
  assert.equal(terra.input, 2);
  assert.equal(terra.output, 12);
});

test('gpt-6-astra carries official cache read/write rates for every name variant', () => {
  for (const m of ['gpt-6-astra', 'openai/gpt-6-astra', 'gpt-6-astra-xhigh', 'gpt-6-astra-max']) {
    const p = getModelPricing(m, { source: 'codex' });
    assert.equal(p.input, 10, m);
    assert.equal(p.output, 50, m);
    assert.equal(p.cache_read, 1, m);
    assert.equal(p.cache_write, 12.5, m);
  }
});

test('new Claude and OpenAI models resolve their official bundled prices', () => {
  const opus = getModelPricing('claude-opus-5-5', { source: 'claude' });
  assert.equal(opus.input, 4);
  assert.equal(opus.output, 20);
  assert.equal(opus.cache_read, 0.2);
  assert.equal(opus.cache_write, 5);

  const sol = getModelPricing('gpt-6-sol', { source: 'codex' });
  assert.equal(sol.input, 2);
  assert.equal(sol.output, 10);
  assert.equal(sol.cache_read, 0.2);
  assert.equal(sol.cache_write, 2.5);

  const luna = getModelPricing('gpt-6-luna', { source: 'codex' });
  assert.equal(luna.input, 0.1);
  assert.equal(luna.output, 0.5);
  assert.equal(luna.cache_read, 0.01);
  assert.equal(luna.cache_write, 0.125);
});

test('gpt-6-astra codex row bills cached input at the cache-read rate, not zero', () => {
  const row = makeRow({
    source: 'codex',
    model: 'gpt-6-astra',
    input_tokens: 100_000,
    cached_input_tokens: 1_000_000,
    output_tokens: 10_000,
    total_tokens: 1_110_000,
  });
  // 0.1M × $10 + 1M × $1 + 0.01M × $50
  assert.equal(roundCostUsd(computeRowCost(row)), 2.5);
});

test('cursor gpt-5.4-mini tier resolves to mini, not gpt-5.4', () => {
  const p = getModelPricing('gpt-5.4-mini-medium', { source: 'cursor' });
  assert.equal(p.input, 0.75);
  assert.equal(p.output, 4.5);
});

test('cursor claude-fable-5 reasoning tiers resolve to fable-5, not sonnet', () => {
  for (const m of ['claude-fable-5-thinking-max', 'claude-fable-5-thinking-high']) {
    const p = getModelPricing(m, { source: 'cursor' });
    assert.equal(p.input, 10, m);
    assert.equal(p.output, 50, m);
  }
});

test('cursor claude-fable-5-1 reasoning tiers resolve to fable-5-1', () => {
  for (const m of ['claude-fable-5-1-thinking-max', 'claude-fable-5-1-thinking-high']) {
    const p = getModelPricing(m, { source: 'cursor' });
    assert.equal(p.input, 10, m);
    assert.equal(p.output, 50, m);
    assert.equal(p.cache_read, 0.25, m);
    assert.equal(p.cache_write, 12.5, m);
  }
});

test('cursor composer fast tiers fall back to their base composer price', () => {
  const c2 = getModelPricing('composer-2-fast', { source: 'cursor' });
  assert.equal(c2.input, 0.5);
  assert.equal(c2.output, 2.5);
  const c25 = getModelPricing('composer-2.5-fast', { source: 'cursor' });
  assert.equal(c25.input, 0.5);
  assert.equal(c25.output, 2.5);
});

test('cursor auto uses the Cursor-specific price instead of a global alias', () => {
  const p = getModelPricing('auto', { source: 'cursor' });
  assert.equal(p.input, 1.25);
  assert.equal(p.output, 6);
  assert.equal(p.cache_read, 0.25);
});

test('cursor composer without a concrete version does not resolve to MiniMax', () => {
  const p = getModelPricing('composer', { source: 'cursor' });
  assert.notEqual(p.input, 0.3);
  assert.notEqual(p.output, 1.2);
});

test('auto does not globally resolve to MiniMax', () => {
  const p = getModelPricing('auto');
  assert.notEqual(p.input, 0.3);
  assert.notEqual(p.output, 1.2);
});

test('codex row folds reasoning into output cost only', () => {
  const row = makeRow({
    source: 'codex',
    model: 'gpt-5.4',
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    reasoning_output_tokens: 500_000,
    total_tokens: 2_500_000,
  });
  const withReasoning = computeRowCost(row);
  const withoutReasoning = computeRowCost({
    ...row,
    reasoning_output_tokens: 0,
  });
  assert.equal(withReasoning, withoutReasoning);
});

test('cursor row prefers reported_cost_usd over pricing table', () => {
  const row = makeRow({
    source: 'cursor',
    model: 'claude-4-sonnet',
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    total_tokens: 2_000_000,
    reported_cost_usd: 12.34,
  });
  assert.equal(computeRowCost(row), 12.34);
});

test('cursor row without reported_cost falls back to pricing table', () => {
  const row = makeRow({
    source: 'cursor',
    model: 'auto',
    input_tokens: 1_000_000,
    output_tokens: 0,
    total_tokens: 1_000_000,
  });
  const cost = computeRowCost(row);
  assert.ok(Math.abs(cost - 1.25) < 0.001);
});

test('unknown model uses builtin default rates', () => {
  assert.equal(isModelPriced('totally-unknown-model-xyz'), true);
  const p = getModelPricing('totally-unknown-model-xyz');
  assert.equal(p.input, 1);
  assert.equal(p.output, 5);
  const row = makeRow({
    source: 'claude',
    model: 'totally-unknown-model-xyz',
    input_tokens: 1_000_000,
    total_tokens: 1_000_000,
  });
  assert.equal(computeRowCost(row), 1);
});

test('overlay exact overrides builtin same key', () => {
  applyRemotePricingOverlay({
    exact: {
      'composer-1': { input: 99, output: 100 },
    },
  });
  const p = getModelPricing('composer-1');
  assert.equal(p.input, 99);
  assert.equal(p.output, 100);
});

test('overlay miss falls back to builtin', () => {
  applyRemotePricingOverlay({
    exact: {
      'brand-new-overlay-only': { input: 2, output: 8 },
    },
  });
  const overlayHit = getModelPricing('brand-new-overlay-only');
  assert.equal(overlayHit.input, 2);
  const builtinHit = getModelPricing('anthropic/claude-sonnet-4-5');
  assert.equal(builtinHit.input, 3);
});

test('overlay alias can resolve to builtin exact', () => {
  applyRemotePricingOverlay({
    exact: {},
    alias: {
      'my-auto-alias': 'anthropic/claude-sonnet-4-5',
    },
  });
  const p = getModelPricing('my-auto-alias');
  assert.equal(p.input, 3);
  assert.equal(p.output, 15);
});

test('default applies when both overlay and builtin miss', () => {
  applyRemotePricingOverlay({
    exact: {},
    default: { input: 7, output: 9, cache_read: 0.5 },
  });
  const p = getModelPricing('totally-unknown-model-xyz-default');
  assert.equal(p.input, 7);
  assert.equal(p.output, 9);
  assert.equal(p.cache_read, 0.5);
  assert.equal(isModelPriced('totally-unknown-model-xyz-default'), true);
});

test('remote default preferred over builtin default in stacked lookup', () => {
  const builtin: PricingData = {
    exact: {},
    default: { input: 1, output: 2 },
  };
  const overlay: PricingData = {
    exact: {},
    default: { input: 3, output: 4 },
  };
  const hit = lookupPricingStacked('unknown-x', overlay, builtin);
  assert.equal(hit.source, 'default');
  assert.equal(hit.value?.input, 3);
});

test('validatePricingData accepts empty exact and alias-only overlay', () => {
  const ok = validatePricingData({
    exact: {},
    alias: { foo: 'composer-1' },
  });
  assert.equal(ok.ok, true);
});

test('validatePricingData rejects bad rates', () => {
  const bad = validatePricingData({
    exact: { m: { input: -1, output: 1 } },
  });
  assert.equal(bad.ok, false);
});

test('failed refresh does not clear existing overlay', async () => {
  applyRemotePricingOverlay({
    exact: { 'keep-me': { input: 11, output: 22 } },
  });
  assert.equal(getModelPricing('keep-me').input, 11);

  let calls = 0;
  const stop = startPricingRefresh({
    url: 'https://example.invalid/pricing.json',
    ttlMs: 60_000,
    firstFetchTimeoutMs: 1_000,
    fetchImpl: (async () => {
      calls += 1;
      return new Response('nope', { status: 500 });
    }) as typeof fetch,
  });

  assert.equal(await stop.ready, false);
  assert.ok(calls >= 1);
  assert.equal(getModelPricing('keep-me').input, 11);
  assert.equal(getPricingStatus().hasOverlay, true);
  stop();
});

test('models.dev startup refresh converts official text prices and preserves bundled supplements', async () => {
  const stop = startPricingRefresh({
    url: 'https://models.dev/catalog.json', firstFetchTimeoutMs: 1_000,
    fetchImpl: async () => new Response(JSON.stringify({ providers: {
      openai: { models: {
        'gpt-runtime-fixture': { id: 'gpt-runtime-fixture', cost: { input: 7, output: 21 }, release_date: '2026-10-20', limit: { context: 262144 } },
        'gpt-image-fixture': { id: 'gpt-image-fixture', cost: { input: 99, output: 99 } },
      } },
      'kimi-code-plan-cn': { models: { 'kimi-for-coding': { id: 'kimi-for-coding', name: 'Kimi fixture', cost: { input: 0, output: 0 } } } },
      'third-party': { models: { 'gpt-runtime-fixture': { id: 'gpt-runtime-fixture', cost: { input: 999, output: 999 } } } },
    } })),
  });
  assert.equal(await stop.ready, true);
  assert.equal(getModelPricing('openai/gpt-runtime-fixture').input, 7);
  assert.equal(getModelPricing('claude-fable-5').input, 10);
  const overlay = getRemotePricingOverlay()!;
  assert.equal(overlay.exact['openai/gpt-image-fixture'], undefined);
  assert.equal(overlay.exact['third-party/gpt-runtime-fixture'], undefined);
  assert.equal(overlay.exact['kimi-code-plan-cn/kimi-for-coding'], undefined);
  assert.equal(overlay.model_metadata?.['openai/gpt-runtime-fixture']?.context_window, 262144);
  assert.equal(overlay.subscription_models?.['kimi-code-plan-cn/kimi-for-coding']?.display_name, 'Kimi fixture');
  stop();
});

test('invalid models.dev catalog keeps the previous prices', async () => {
  applyRemotePricingOverlay({ exact: { keep: { input: 8, output: 9 } } });
  const stop = startPricingRefresh({ url: 'https://models.dev/catalog.json', firstFetchTimeoutMs: 1_000,
    fetchImpl: async () => new Response(JSON.stringify({ providers: {} })),
  });
  assert.equal(await stop.ready, false);
  assert.equal(getModelPricing('keep').input, 8);
  stop();
});

test('cached overlays retain model and subscription metadata', () => {
  const result = validatePricingData({ exact: {}, model_metadata: { m: { display_name: 'Model', featured: true } }, subscription_models: { s: { display_name: 'Subscription' } } });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.data.model_metadata?.m?.display_name, 'Model');
  assert.equal(result.data.subscription_models?.s?.display_name, 'Subscription');
});

test('a stopped refresh cannot block or overwrite a new runtime refresh', async () => {
  let finish!: (response: Response) => void;
  const old = startPricingRefresh({ url: 'https://example.test/old', fetchImpl: async () => new Promise(resolve => { finish = resolve; }) });
  old();
  const current = startPricingRefresh({ url: 'https://example.test/new', firstFetchTimeoutMs: 1_000,
    fetchImpl: async () => new Response(JSON.stringify({ exact: { current: { input: 7, output: 21 } } })),
  });
  finish(new Response(JSON.stringify({ exact: { obsolete: { input: 99, output: 99 } } })));
  assert.equal(await current.ready, true);
  assert.equal(getModelPricing('current').input, 7);
  assert.equal(getRemotePricingOverlay()?.exact.obsolete, undefined);
  current();
});

test('invalid supported models.dev rates cannot replace cached prices', async () => {
  applyRemotePricingOverlay({ exact: { keep: { input: 8 } } });
  const stop = startPricingRefresh({ url: 'https://models.dev/catalog.json', firstFetchTimeoutMs: 1_000,
    fetchImpl: async () => new Response(JSON.stringify({ providers: { openai: { models: {
      'gpt-fixture': { id: 'gpt-fixture', cost: { input: -1, output: 3 } },
    } } } })),
  });
  assert.equal(await stop.ready, false);
  assert.equal(getModelPricing('keep').input, 8);
  stop();
});

test('identical overlay fetch does not fire onUpdate', async () => {
  applyRemotePricingOverlay({
    exact: { 'stable-model': { input: 1, output: 2 } },
  });
  let updates = 0;
  const stop = startPricingRefresh({
    url: 'https://cdn.example/pricing.json',
    firstFetchTimeoutMs: 1_000,
    onUpdate: () => {
      updates += 1;
    },
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          exact: { 'stable-model': { input: 1, output: 2 } },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      )) as typeof fetch,
  });

  assert.equal(await stop.ready, true);
  assert.equal(updates, 0);
  stop();
});

test('successful refresh replaces overlay', async () => {
  const body = JSON.stringify({
    exact: { 'from-remote': { input: 5, output: 6 } },
  });
  const stop = startPricingRefresh({
    url: 'https://cdn.example/pricing.json',
    ttlMs: 60_000,
    firstFetchTimeoutMs: 1_000,
    fetchImpl: (async () =>
      new Response(body, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch,
  });

  assert.equal(await stop.ready, true);
  assert.equal(getPricingStatus().hasOverlay, true);
  assert.equal(getModelPricing('from-remote').input, 5);
  assert.equal(getModelPricing('anthropic/claude-sonnet-4-5').input, 3);
  stop();
});

test('successful refresh persists overlay for the next cold start', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-pricing-'));
  try {
    const body = JSON.stringify({
      exact: { 'cached-model': { input: 4, output: 8 } },
    });
    const stop = startPricingRefresh({
      url: 'https://cdn.example/pricing.json',
      ttlMs: 60_000,
      dataDir: dir,
      firstFetchTimeoutMs: 1_000,
      fetchImpl: (async () =>
        new Response(body, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    });
    assert.equal(await stop.ready, true);
    stop();

    const saved = JSON.parse(await readFile(pricingOverlayPath(dir), 'utf8')) as {
      exact: { 'cached-model': { input: number } };
    };
    assert.equal(saved.exact['cached-model']?.input, 4);

    resetPricingRuntime();
    assert.equal(getPricingStatus().hasOverlay, false);
    assert.equal(loadCachedPricingOverlay(dir), true);
    assert.equal(getModelPricing('cached-model').input, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('first fetch timeout does not drop a later overlay', async () => {
  let finish: ((value: Response) => void) | undefined;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const stop = startPricingRefresh({
    url: 'https://cdn.example/slow.json',
    ttlMs: 60_000,
    firstFetchTimeoutMs: 40,
    fetchImpl: (async () => pending) as typeof fetch,
  });

  assert.equal(await stop.ready, false);
  assert.equal(getPricingStatus().hasOverlay, false);
  assert.equal((getPricingStatus() as { refreshing?: boolean }).refreshing, true);

  finish!(
    new Response(JSON.stringify({ exact: { 'late-model': { input: 3, output: 9 } } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(getModelPricing('late-model').input, 3);
  assert.equal((getPricingStatus() as { refreshing?: boolean }).refreshing, false);
  stop();
});

test('loadCachedPricingOverlay ignores missing or invalid files', () => {
  assert.equal(loadCachedPricingOverlay('/tmp/tud-pricing-does-not-exist'), false);
});

test('bundled mode still loads a valid persisted overlay without any network request', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-pricing-offline-'));
  try {
    await writeFile(pricingOverlayPath(dir), JSON.stringify({ exact: { 'cached-only': { input: 6, output: 9 } } }));
    const stop = startPricingRefresh({ url: '', dataDir: dir, fetchImpl: async () => assert.fail('unexpected network request') });
    assert.equal(await stop.ready, true);
    assert.equal(getModelPricing('cached-only').input, 6);
    stop();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('roundCostUsd keeps 8 decimals instead of rounding to cents', () => {
  assert.equal(roundCostUsd(4.516), 4.516);
  assert.equal(roundCostUsd(4.516 + 4.516), 9.032);
  assert.equal(Math.round(4.516 * 100) / 100, 4.52);
  assert.notEqual(roundCostUsd(4.516), 4.52);
});
});
