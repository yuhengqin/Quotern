// Opt-in acceptance: built Desktop + browser renderer, synthetic API only.
// Run after both builds: corepack pnpm test:session-detail-ui [fresh-output]
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixtureApp as app, FixtureWindow as BrowserWindow, fixtureIpc as ipcMain, fixtureClipboard as clipboard, fixtureReferenceTheme as updateReferencePricingTheme } from './renderer-fixture.mjs';
import { connectPage, unusedPort, wait } from './desktop-cdp.mjs';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspace = path.resolve(desktop, '../..');
const output = path.resolve(process.argv[2] ?? path.join(workspace, `.quotern-dev/session-detail-ui-${Date.now()}-${process.pid}`));
assert.ok(!existsSync(output), 'Provide a fresh dedicated output directory');
// Keep the host locale different from the initial Chinese fixture on every runner.
app.commandLine.appendSwitch('lang', 'en-US');
app.setPath('userData', path.join(output, 'profile'));
app.on('window-all-closed', () => {});
await mkdir(path.join(output, 'profile'), { recursive: true });
const debugPort = await unusedPort();
app.commandLine.appendSwitch('remote-debugging-port', String(debugPort));
const fixtureClipboardDirectory = 'D:\\Fixture\\Quotern\\a-long-project-directory-for-session-detail-acceptance';
let fixtureDirectory = '\\\\?\\' + fixtureClipboardDirectory;
const title = '评估用量统计的显示格式 · 多层子代理与分叉会话';
const price = { matchedModel: 'fixture-model', table: 'fixture', matchMethod: 'exact', rates: { input: 2, output: 10, cache_read: 0.2, cache_write: 2 }, unpricedTokens: 0, ruleReferences: [], assumptions: [] };
const model = (tokens, cost, name = 'gpt-fixture-model-with-a-long-name') => ({ model: name, tokens, costUsd: cost, knownCostUsd: cost ?? 0.5, costKind: cost == null ? 'mixed' : 'estimated', requests: 111, input_tokens: tokens * 0.01, cached_input_tokens: tokens * 0.98, cache_creation_input_tokens: 0, output_tokens: tokens * 0.007, reasoning_output_tokens: tokens * 0.003, serviceTiers: ['standard'], pricing: price });
const root = { source: 'codex', sessionId: 'fixture-root', sessionTitle: title, projectLabel: 'Quotern', model: 'gpt-fixture-model-with-a-long-name', lastActivityAt: '2026-10-25T05:38:22Z', tokens: 20_000_000, costUsd: 6, costKind: 'estimated', sharePercent: 20, models: [model(20_000_000, 6)], detailsComplete: true, billing: { service: 'openai', mode: 'subscription', accountRef: 'fixture-account', evidence: 'recorded' }, context: null, taskSeconds: 1140, taskTimingKind: 'recorded',
  insights: { parentId: null, relationKind: 'unknown', relationConflict: false, orphan: false, agentRole: null, agentNickname: null, firstActivityAt: '2026-10-25T05:18:13Z', messageCount: 23, ownTokens: 20_000_000, ownCostUsd: 6, subagentTokens: 800_000, subagentCostUsd: 3.4, combinedTokens: 21_100_000, combinedCostUsd: null, combinedKnownCostUsd: 9.9, descendantCount: 2, relatedUsage: [
    { source: 'codex', sessionId: 'fixture-child', sessionTitle: '子代理：核对费用来源', tokens: 800_000, costUsd: 3.4, knownCostUsd: 3.4, costKind: 'estimated', relationKind: 'subagent', agentRole: 'reviewer', agentNickname: 'Check', models: [{ ...model(800_000, 3.4), serviceTiers: ['standard', 'fast'] }], detailsComplete: true },
    { source: 'codex', sessionId: 'fixture-fork', sessionTitle: '分叉：部分费用尚未确定', tokens: 300_000, costUsd: null, knownCostUsd: 0.5, costKind: 'mixed', relationKind: 'fork', agentRole: null, agentNickname: null, models: [model(300_000, null, 'unpriced-fixture-model')], detailsComplete: true },
  ], performance: { tokensPerSecond: 60.444, estimatedRequestCount: 3, estimatedDurationMs: 33403, ttftMs: 2790.5, ttftSampleCount: 4, kind: 'estimated' }, signals: { toolCalls: 0, editTurns: 0, retryTurns: 0, firstPass: null, errorCount: 0, compactionCount: 1, costPerEdit: null, tokensPerEdit: null, coverage: 'partial' }, resumeCommand: 'codex resume fixture-root' },
};
const empty = { ...root, sessionId: 'fixture-empty', sessionTitle: 'Missing metrics / unknown usage', model: 'unknown', tokens: null, costUsd: null, costKind: 'unknown', models: [], detailsComplete: false, insights: undefined };
const unassigned = { ...root, sessionId: 'fixture-unassigned', sessionTitle: 'Partial model allocation', tokens: 1000, costUsd: 6, unallocatedCostUsd: 2, models: [model(800, 4)], detailsComplete: false, insights: undefined, taskTimingKind: 'estimated' };
const unclassified = { ...root, sessionId: 'fixture-unclassified', sessionTitle: 'Unclassified token remainder', tokens: 1000, costUsd: 0, models: [{ ...model(1000, 0), requests: 0, cached_input_tokens: 880 }], detailsComplete: false, insights: undefined, taskTimingKind: 'mixed' };
const child = { ...root, ...root.insights.relatedUsage[0], insights: { ...root.insights, parentId: root.sessionId, relationKind: 'subagent', ownTokens: 800_000, ownCostUsd: 3.4, descendantCount: 1, relatedUsage: [root.insights.relatedUsage[1]], combinedTokens: 1_100_000, combinedCostUsd: null, combinedKnownCostUsd: 3.9 } };
const fork = { ...root, ...root.insights.relatedUsage[1], insights: undefined };
const emptyKnown = { ...empty, sessionId: 'fixture-empty-known', sessionTitle: 'No model details with known usage', model: 'known-model-without-details', tokens: 1000, costUsd: 6, costKind: 'recorded', unallocatedCostUsd: 6 };
const emptySubtotal = { ...emptyKnown, sessionId: 'fixture-empty-subtotal', sessionTitle: 'No model details with a known subtotal', tokens: 0, costUsd: 0, unallocatedCostUsd: 0,
  insights: { ...root.insights, ownTokens: 0, ownCostUsd: 0, subagentTokens: 1000, subagentCostUsd: null, combinedTokens: 1000, combinedCostUsd: null, combinedKnownCostUsd: 1.5, descendantCount: 1,
    relatedUsage: [{ ...root.insights.relatedUsage[0], tokens: 1000, costUsd: null, knownCostUsd: 1.5, costKind: 'mixed', models: [] }],
  },
};
const emptyZero = { ...empty, sessionId: 'fixture-empty-zero', sessionTitle: 'No model details with recorded zero usage', tokens: 0, costUsd: 0, costKind: 'recorded' };
const zeroPerformance = { ...root, sessionId: 'fixture-zero-performance', sessionTitle: 'Valid zero performance', insights: { ...root.insights, performance: { ...root.insights.performance, tokensPerSecond: 0, ttftMs: 0 } } };
const partialPerformance = { ...zeroPerformance, sessionId: 'fixture-partial-performance', sessionTitle: 'Only throughput is available', insights: { ...zeroPerformance.insights, performance: { ...zeroPerformance.insights.performance, ttftMs: null } } };
const multi = { ...root, sessionId: 'fixture-multi', sessionTitle: 'Multiple related sessions', insights: { ...root.insights, relatedUsage: root.insights.relatedUsage.map(member => ({ ...member, relationKind: 'subagent' })) } };
const legacy = { ...root, sessionId: 'fixture-legacy-details', sessionTitle: 'Legacy related details unavailable', insights: { ...root.insights, relatedUsage: undefined } };
const multiplePrices = { ...root, sessionId: 'fixture-multiple-prices', sessionTitle: 'One model with multiple pricing records', insights: { ...root.insights, descendantCount: 1, relatedUsage: [{ ...root.insights.relatedUsage[0], models: [{ ...model(800_000, 3.4), pricing: { ...price, table: 'fixture-overlay', rates: { ...price.rates, input: 3 } } }] }] } };
const unknownModel = { ...empty, sessionId: 'fixture-unknown-model', sessionTitle: 'Recorded usage with an unknown model name', tokens: 1000, models: [{ ...model(1000, null, 'unknown'), requests: null, input_tokens: null, cached_input_tokens: null, cache_creation_input_tokens: null, output_tokens: null, reasoning_output_tokens: null, pricing: null }] };
const pricedModel = { ...model(1_600_000, 3.05), input_tokens: 1_000_000, cached_input_tokens: 500_000, output_tokens: 85_000, reasoning_output_tokens: 15_000, costBreakdown: [
  { category: 'input', tokens: 1_000_000, rateUsdPerMillion: 2, costUsd: 2, knownCostUsd: 2 },
  { category: 'cache_read', tokens: 500_000, rateUsdPerMillion: 0.1, costUsd: 0.05, knownCostUsd: 0.05 },
  { category: 'cache_write', tokens: 0, rateUsdPerMillion: 2.5, costUsd: 0, knownCostUsd: 0 },
  { category: 'output', tokens: 100_000, rateUsdPerMillion: 10, costUsd: 1, knownCostUsd: 1 },
] };
const priced = { ...root, sessionId: 'fixture-priced', sessionTitle: 'Model with verifiable item costs', tokens: 1_600_000, costUsd: 3.05, models: [pricedModel], insights: undefined };
const recorded = { ...priced, sessionId: 'fixture-recorded', sessionTitle: 'Source-reported model cost without item charges', costUsd: 7, costKind: 'recorded', models: [{ ...pricedModel, costUsd: 7, knownCostUsd: 7, costKind: 'recorded', costBreakdown: pricedModel.costBreakdown.map(item => ({ ...item, costUsd: null, knownCostUsd: 0 })) }] };
const partialPriced = { ...priced, sessionId: 'fixture-partial-priced', sessionTitle: 'Cache lifetimes with partial item charges', tokens: 1_900_000, costUsd: null, costKind: 'mixed', models: [{ ...pricedModel, tokens: 1_900_000, cache_creation_input_tokens: 300_000, costUsd: null, knownCostUsd: 3.4, costKind: 'mixed', costBreakdown: [...pricedModel.costBreakdown.filter(item => item.category !== 'cache_write'),
  { category: 'cache_write_5m', tokens: 200_000, rateUsdPerMillion: 1.25, costUsd: 0.25, knownCostUsd: 0.25 },
  { category: 'cache_write_1h', tokens: 100_000, rateUsdPerMillion: 2, costUsd: null, knownCostUsd: 0.1 },
] }] };
const tieredModel = { ...model(723_000, 0.6415), model: 'gpt-6.1-sol', requests: 3, input_tokens: 30_000, cached_input_tokens: 660_000,
  cache_creation_input_tokens: 3_000, output_tokens: 18_000, reasoning_output_tokens: 12_000, serviceTiers: ['standard', 'fast', 'flex'], costBreakdown: [
    ...[['input', 10_000, 4, 0.04], ['cache_read', 280_000, 0.2, 0.056], ['cache_write', 1_000, 5, 0.005], ['output', 10_000, 15, 0.15]].map(([category, tokens, rateUsdPerMillion, costUsd]) => ({ category, tokens, rateUsdPerMillion, costUsd, knownCostUsd: costUsd, conditions: { minInputTokens: 272_000 } })),
    ...[['input', 10_000, 4, 0.04], ['cache_read', 100_000, 0.2, 0.02], ['cache_write', 1_000, 5, 0.005], ['output', 10_000, 20, 0.2]].map(([category, tokens, rateUsdPerMillion, costUsd]) => ({ category, tokens, rateUsdPerMillion, costUsd, knownCostUsd: costUsd, conditions: { serviceTier: 'fast', maxInputTokens: 272_000 } })),
    ...[['input', 10_000, 2, 0.02], ['cache_read', 280_000, 0.1, 0.028], ['cache_write', 1_000, 2.5, 0.0025], ['output', 10_000, 7.5, 0.075]].map(([category, tokens, rateUsdPerMillion, costUsd]) => ({ category, tokens, rateUsdPerMillion, costUsd, knownCostUsd: costUsd, conditions: { serviceTier: 'flex', minInputTokens: 272_000 } })),
  ] };
const tiered = { ...priced, sessionId: 'fixture-tiered', sessionTitle: 'Pricing tiers from applied rules', tokens: 723_000, costUsd: 0.6415, models: [tieredModel] };
const largeActivity = { ...root, sessionId: 'fixture-large-activity', sessionTitle: 'Large activity counts and long labels', insights: { ...root.insights, signals: { ...root.insights.signals, toolCalls: Number.MAX_SAFE_INTEGER, editTurns: 100_000_000, retryTurns: 0, errorCount: 0, compactionCount: 1 } } };
let locale = 'zh-CN';
let directoryFailure = false;
let actionsUnavailable = false;
let resumeBlocked = false;
let actionFailure = false;
const actionCalls = [];
const activityCalls = [];
let detailFailure = false;
let detailMissing = false;
let detailDelay = 0;
let navigation = null;
const api = async (route, init) => {
  const url = new URL(route, 'http://fixture.local');
  // This fixture deliberately models a runtime predating the paged endpoints.
  if (['/functions/tud-session-list', '/functions/tud-session-detail'].includes(url.pathname)) return { status: 404, body: { success: false, message: 'NOT_FOUND', data: null } };
  if (url.pathname === '/functions/tud-pricing') return { status: 200, body: { success: true, data: { pricing: { exact: Object.fromEntries(['gpt-fixture-model-with-a-long-name', 'unpriced-fixture-model', 'unrelated-model'].map(name => [`openai/${name}`, { input: 2, output: 10, cache_read: 0.2, cache_write: 2 }])) }, status: { hasOverlay: true, updatedAt: '2026-10-25T05:40:00Z', refreshing: false } } } };
  if (url.pathname.endsWith('usage-model-breakdown')) return { status: 200, body: { success: true, data: { models: [] } } };
  if (url.pathname === '/functions/tud-session-actions') {
    if (directoryFailure || actionsUnavailable) return { status: 503, body: { success: false, message: 'FIXTURE_ACTIONS_UNAVAILABLE', data: null } };
    if (init?.method === 'POST') {
      const body = JSON.parse(init.body);
      assert.deepEqual(Object.keys(body).sort(), ['action', 'sessionId', 'source']);
      assert.equal(Object.entries(init.headers).find(([name]) => name.toLowerCase() === 'x-quotern-session-action')?.[1], 'fixture-action-token');
      actionCalls.push(body);
      await wait(350);
      return actionFailure ? { status: 500, body: { success: false, message: 'SESSION_CLI_UNAVAILABLE', data: null } } : { status: 200, body: { success: true, data: { action: body.action } } };
    }
    return { status: 200, body: { success: true, data: { directory: fixtureDirectory, token: 'fixture-action-token', canOpenDirectory: true, canResume: !resumeBlocked, resumeCommand: resumeBlocked ? null : `codex resume ${url.searchParams.get('sessionId')}`, reason: null, resumeReason: resumeBlocked ? 'SESSION_RESUME_PROFILE_REQUIRED' : null } } };
  }
  if (url.pathname === '/functions/tud-session-directory') return directoryFailure ? { status: 503, body: { success: false, message: 'FIXTURE_UNAVAILABLE', data: null } } : { status: 200, body: { success: true, data: { directory: fixtureDirectory } } };
  if (url.pathname === '/functions/tud-session-activity') {
    activityCalls.push(url.search);
    const fallback = !url.searchParams.has('sessionId') && url.searchParams.has('sources');
    if (fallback && detailDelay) await wait(detailDelay);
    if (fallback && detailFailure) return { status: 500, body: { success: false, message: 'FIXTURE_DETAIL_FAILURE', data: null } };
    const id = url.searchParams.get('sessionId');
    const row = [empty, unassigned, unclassified, child, emptyKnown, emptySubtotal, emptyZero, zeroPerformance, partialPerformance, multi, legacy, multiplePrices, unknownModel, largeActivity, priced, recorded, partialPriced, tiered].find(row => row.sessionId === id) ?? root;
    // Model the legacy runtime: any exact identity request uses collected history,
    // regardless of newer UI-only parameters. Bounded source requests stay selected.
    return { status: 200, body: { success: true, data: { sessions: id ? [row] : detailMissing ? [root, fork] : [root, child, fork], totalTokens: 21_100_000, attributedTokens: 21_100_000, otherTokens: 0, tokenTotalMismatch: false, missingSources: [], observedAt: '2026-10-25T05:40:00Z', billing: [], range: { fromDate: '2026-10-01', toDate: '2026-10-25', kind: id ? 'collected' : 'selected' } } } };
  }
  return { status: 503, body: { success: false, message: 'FIXTURE_NOT_PROVIDED', data: null } };
};
const until = async (predicate, label) => { for (let i = 0; i < 100; i++) { if (await predicate()) return; await wait(100); } throw Error('Timed out: ' + label); };
const button = text => `[...document.querySelectorAll('[role="dialog"] button')].find(el=>el.textContent.trim()===${JSON.stringify(text)} && !el.closest('details:not([open])'))`;
const summary = text => `[...document.querySelectorAll('[role="dialog"] summary')].find(el=>el.textContent.includes(${JSON.stringify(text)}))`;
const dialog = 'document.querySelector("[role=dialog]")';
const help = label => `[...document.querySelectorAll('[role="dialog"] button')].find(el=>el.getAttribute('aria-label')===${JSON.stringify(label)})`;
const modelToggle = `${dialog}.querySelector('table button[aria-expanded]')`;
const text = client => client.evaluate(`${dialog}?.innerText ?? ''`);
const checks = [], windows = [], clients = [];
let server;

async function connect(window) {
  let target;
  await until(async () => { try { target = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find(page => page.type === 'page' && page.url === window.webContents.getURL()); return Boolean(target); } catch { return false; } }, 'renderer debugger');
  const client = await connectPage(target, { waitForActionability: true }); clients.push(client); return client;
}
async function noOverflow(client, label) {
  const layout = await client.evaluate(`(() => {
    const d=${dialog}, right=d.getBoundingClientRect().right;
    const overflow=[...d.querySelectorAll('*')].filter(e=>{const r=e.getBoundingClientRect();return r.width&&r.height&&!e.parentElement?.closest('[role="region"]')&&r.right>right+2;});
    return { fits:d.scrollWidth<=d.clientWidth+1&&!overflow.length, overflow:overflow.slice(0,5).map(e=>({tag:e.tagName,text:e.textContent.slice(0,100),right:e.getBoundingClientRect().right})) };
  })()`);
  assert.equal(layout.fits, true, `${label}: ${JSON.stringify(layout.overflow)}`);
}
async function pricingHeadingsVisible(client) {
  assert.equal(await client.evaluate(`(() => {
    const row = document.querySelector('[data-pricing-row="model"]');
    const headings = [...document.querySelectorAll('[role="columnheader"]')];
    return Boolean(row && headings.length && headings.every(heading => {
      const range = document.createRange(); range.selectNodeContents(heading);
      return range.getBoundingClientRect().bottom <= row.getBoundingClientRect().top + 1;
    }));
  })()`), true, 'all header text, including wrapped English labels, stays above the first price row');
}
async function checkPricingTiers(client, label) {
  await client.evaluate('localStorage.setItem("quotern-token-unit-mode", "international"); true');
  await client.click(modelToggle);
  assert.deepEqual(await client.evaluate(`[...${dialog}.querySelectorAll('[data-pricing-item]')].map(row=>row.dataset.pricingItem)`), ['input','cache_read','cache_write','output']);
  const trigger = `${dialog}.querySelector('[data-pricing-rate="input"]')`;
  await client.evaluate(`(${trigger}).scrollIntoView({block:'center'}); (${trigger}).focus(); true`);
  await client.screenshot(path.join(output, `${label}-pricing-summary.png`));
  await client.key('Enter');
  await until(() => client.evaluate(`Boolean(document.querySelector('[data-pricing-tiers="input"]'))`), 'keyboard opens rate tiers');
  const rows = await client.evaluate(`[...document.querySelector('[data-pricing-tiers="input"] tbody').rows].map(row=>[...row.cells].map(cell=>cell.innerText))`);
  assert.equal(rows.length, 3, 'equal unit prices with different applied conditions stay separate');
  assert.equal(rows.filter(row=>row[2]==='$4').length, 2);
  assert.ok(rows.some(row=>row[0].includes('Fast') && row[0].includes('≤ 272K')));
  assert.ok(rows.some(row=>row[0].includes('Flex') && row[0].includes('> 272K')));
  await client.screenshot(path.join(output, `${label}-pricing-tiers.png`));
  await client.key('Escape');
  await until(() => client.evaluate(`!document.querySelector('[data-pricing-tiers]') && document.activeElement?.dataset.pricingRate==='input' && Boolean(${dialog})`), 'rate Escape restores trigger without closing session');
  await client.click(trigger);
  await until(() => client.evaluate(`Boolean(document.querySelector('[data-pricing-tiers]'))`), 'mouse opens rate tiers');
  const contextHelp = 'document.querySelector("[data-model-pricing] button[aria-haspopup=dialog]")';
  const contextPoint = await client.evaluate(`(()=>{const r=(${contextHelp}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...contextPoint, button: 'none', buttons: 0, pointerType: 'mouse' });
  await until(() => client.evaluate('Boolean(document.querySelector(".help-popup"))'), 'hover help above open pricing tiers');
  await client.key('Escape');
  await until(() => client.evaluate('!document.querySelector(".help-popup")'), 'Escape dismisses only the newest help');
  assert.equal(await client.evaluate('Boolean(document.querySelector("[data-pricing-tiers]"))'), true, 'Escape preserves the underlying pricing layer');
  // Use the heading, since a flipped popover can cover the header's center.
  await client.click(`${dialog}.querySelector('[data-session-heading]')`);
  await until(() => client.evaluate(`!document.querySelector('[data-pricing-tiers]') && Boolean(${dialog})`), 'outside click closes rate tiers and preserves the session');
  await client.call('Emulation.setDeviceMetricsOverride', { width: 320, height: 760, deviceScaleFactor: 1, mobile: false });
  await client.click(trigger);
  await until(() => client.evaluate(`Boolean(document.querySelector('[data-pricing-tiers]'))`), 'narrow rate tiers');
  assert.equal(await client.evaluate(`(() => {const d=document.querySelector('[data-pricing-tiers]'),r=d.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight&&d.scrollWidth<=d.clientWidth+1;})()`), true, 'tier contents fit the narrow viewport');
  await client.screenshot(path.join(output, `${label}-pricing-tiers-narrow.png`));
  await client.key('Escape');
  await client.call('Emulation.clearDeviceMetricsOverride');
  await client.evaluate(`(${trigger}).scrollIntoView({block:'center'}); (${trigger}).focus(); true`);
  await client.key(' ');
  await until(() => client.evaluate(`Boolean(document.querySelector('[data-pricing-tiers]'))`), 'Space opens rate tiers');
  await client.evaluate(`(() => { const body=${dialog}.querySelector('.modal__body'); body.scrollTop=body.scrollTop>0?0:40; })()`);
  await until(() => client.evaluate(`!document.querySelector('[data-pricing-tiers]')`), 'ancestor scrolling dismisses rate tiers');
  // Park the real pointer outside row help triggers before resizing. Chromium can
  // otherwise open a delayed tooltip underneath the stationary pointer after reflow.
  await client.call('Input.dispatchMouseEvent', {type:'mouseMoved',x:2,y:2});
  await client.call('Emulation.setDeviceMetricsOverride', { width: 320, height: 400, deviceScaleFactor: 1, mobile: false });
  await client.evaluate(`(${trigger}).scrollIntoView({block:'center',inline:'nearest',behavior:'instant'}); true`);
  await client.call('Input.dispatchMouseEvent', {type:'mouseMoved',x:3,y:2});
  // A scroll or resize can put the rate behind a hover preview from the preceding
  // interaction. A real user can dismiss that preview before the next click.
  await client.evaluate('new Promise(resolve=>setTimeout(resolve, 180))');
  if (await client.evaluate('Boolean(document.querySelector(".help-popup"))')) {
    await client.key('Escape');
    await until(() => client.evaluate('!document.querySelector(".help-popup")'), 'dismiss the hover hint before the short-viewport rate action');
  }
  await client.click(trigger);
  await until(() => client.evaluate(`Boolean(document.querySelector('[data-pricing-tiers]'))`), 'short viewport rate tiers');
  const point = await client.evaluate(`(() => { const p=document.querySelector('[data-pricing-tiers]'),r=p.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2,scrollable:p.scrollHeight>p.clientHeight+1}; })()`);
  assert.equal(point.scrollable, true, 'short viewport makes the tier panel internally scrollable');
  await client.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX: 0, deltaY: 120 });
  await until(() => client.evaluate(`Boolean(document.querySelector('[data-pricing-tiers]')?.scrollTop>0)`), 'internal wheel scroll keeps rate tiers open');
  await client.screenshot(path.join(output, `${label}-pricing-tiers-short.png`));
  await client.key('Escape');
  await client.call('Emulation.clearDeviceMetricsOverride');
  checks.push(`${label}-pricing-groups-applied-conditions-equal-rates-keyboard-pointer-and-narrow`);
  checks.push(`${label}-pricing-space-ancestor-dismiss-and-internal-wheel-scroll`);
}
async function main() {
  await mkdir(output, { recursive: true });
  ipcMain.handle('locale:get', () => ({ preference: locale, resolved: locale, systemLocale: locale }));
  ipcMain.handle('theme:get', () => ({ mode: 'light', resolved: 'light' }));
  ipcMain.handle('auto-update:get-state', () => ({ status: 'unsupported', currentVersion: 'fixture' }));
  ipcMain.handle('dashboard-range:get', () => 'last-7-days');
  ipcMain.handle('dashboard-range:set', (_event, value) => value);
  for (const prefix of ['notifications', 'dsh-pet']) {
    ipcMain.handle(`${prefix}:navigation-get`, () => navigation);
    ipcMain.handle(`${prefix}:navigation-ack`, (_event, id) => { if (navigation?.navigationId === id) navigation = null; });
  }
  ipcMain.handle('tud:api-request', (_event, route, init) => api(route, init));
  const window = new BrowserWindow({ width: 1080, height: 900, show: true, desktop: true, webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false } }); windows.push(window);
  await window.loadFile(path.join(desktop, 'out/renderer/index.html'), { hash: '/sessions?sessionSource=codex&sessionId=fixture-root&sessionFocus=initial' });
  const client = await connect(window);
  await until(async () => {
    const routeError = await client.evaluate(`(() => {
      const details = [...document.querySelectorAll('button')].find(button => button.textContent === 'Show Error');
      if (!details) return null;
      details.click();
      return true;
    })()`);
    if (routeError) throw Error(await client.evaluate('document.body.innerText'));
    return (await text(client)).includes(title);
  }, 'notification target detail');
  await wait(300);
  assert.ok((await text(client)).includes('$6'));
  assert.ok(!(await text(client)).includes('≥ $9.9'));
  assert.deepEqual(await client.evaluate(`[...${dialog}.querySelector('.modal__header').querySelectorAll('button')].map(el=>el.textContent.trim())`), ['继续会话','打开文件夹','复制恢复命令','复制项目路径']);
  assert.equal(await client.evaluate(`Boolean(${button('精确数值')}) || Boolean(${button('更多')})`), false);
  assert.ok((await text(client)).includes('2026-10-01'));
  assert.equal(await client.evaluate(`(() => { const usage=${dialog}.querySelector('section[aria-label="用量摘要"]'), activity=${dialog}.querySelector('section[aria-label="本会话活动"]'); return Boolean(usage?.querySelector('table') && usage.querySelector('[aria-label="用量范围"]') && activity?.querySelector('section[aria-label="响应表现"]') && activity.querySelector('section[aria-label="已记录的活动"]') && !usage.contains(activity)); })()`), true, 'the usage control and model table share one region; own activity is separate');
  await client.click(help('已采集历史说明'));
  await until(() => client.evaluate(`document.body.innerText.includes('可能不涵盖会话全部历史')`), 'notification history help');
  assert.equal(await client.evaluate(`(() => { const p=[...document.querySelectorAll('[role="dialog"]')].at(-1); return p.innerText.includes('北京时间（UTC+8）') && !p.innerText.includes('Prompt') && !p.innerText.includes('半小时') && !p.innerText.includes('编辑信号'); })()`), true, 'period help is limited to range and readable timezone');
  await client.key('Escape');
  await until(() => client.evaluate(`document.querySelectorAll('[role="dialog"]').length===1 && document.activeElement?.getAttribute('aria-label')==='已采集历史说明'`), 'history help closes and restores focus');
  await client.click(summary('统计与隐私说明'));
  assert.equal(await client.evaluate(`${dialog}.innerText.includes('Token 按半小时用量桶归集') && ${dialog}.innerText.includes('不展示或上传 Prompt 正文')`), true, 'collection rules and privacy remain available on demand');
  await client.click(summary('统计与隐私说明'));
  const ownPerformance = await client.evaluate(`${dialog}.querySelector('section[aria-label="响应表现"] dl').innerText`);
  const ownActivity = await client.evaluate(`${dialog}.querySelector('section[aria-label="已记录的活动"] dl').innerText`);
  assert.equal(await client.evaluate(`${dialog}.querySelectorAll('table tbody tr').length`), 1);
  assert.equal(await client.evaluate(`Boolean(${dialog}.querySelector('section[aria-label="Token 构成"]'))`), false);
  assert.deepEqual(await client.evaluate(`[...${dialog}.querySelector('table tbody tr').cells].map(cell=>cell.innerText)`), ['gpt-fixture-model-with-a-long-name', '2,000万', '20万', '1,960万', '0', '20万\n其中推理: 6万', '111', '$6']);
  assert.equal(await client.evaluate(`(${modelToggle}).getAttribute('aria-expanded')`), 'false');
  await client.evaluate(`(${modelToggle}).focus(); true`);
  await client.key('Enter');
  await until(() => client.evaluate(`Boolean(${dialog}.querySelector('[data-model-pricing]'))`), 'model pricing expands with Enter');
  assert.equal(await client.evaluate(`Boolean(document.getElementById((${modelToggle}).getAttribute('aria-controls')))`), true);
  assert.equal(await client.evaluate(`${dialog}.querySelector('[data-model-pricing] table tbody tr').cells[1].innerText`), '20万');
  assert.equal(await client.evaluate(`${dialog}.querySelector('[data-model-pricing] table tbody tr').cells[3].innerText`), '—', 'old runtimes do not invent item charges');
  assert.ok((await text(client)).includes('未记录可核对的分项费用'));
  for (const hidden of ['匹配模型', '价格表', '匹配方式与规则', 'fixture-overlay', 'prefix-strip']) assert.equal((await text(client)).includes(hidden), false);
  await client.screenshot(path.join(output, 'desktop-model-expanded.png'));
  await client.key(' ');
  await until(() => client.evaluate(`!${dialog}.querySelector('[data-model-pricing]')`), 'model pricing collapses with Space');
  assert.equal(await client.evaluate(`document.activeElement === (${modelToggle})`), true);
  checks.push('model-pricing-keyboard-expansion-and-safe-legacy-item-costs');
  assert.equal(await client.evaluate(`getComputedStyle(${dialog}.querySelector('section[aria-label="会话信息"] dl')).gridTemplateColumns.split(' ').length`), 2, 'wide session information uses two columns');
  assert.equal(await client.evaluate(`getComputedStyle(${dialog}.querySelector('section[aria-label="已记录的活动"] dl')).gridTemplateColumns.split(' ').length`), 3, 'wide short activity metrics use three columns');
  await client.click(help('费用说明'));
  await until(() => client.evaluate(`document.body.innerText.includes('不代表实际账单')`), 'concise cost explanation');
  assert.equal(await client.evaluate(`[...document.querySelectorAll('[role="dialog"]')].at(-1).innerText.includes('匹配模型')`), false, 'rate tables stay out of the small cost popover');
  assert.equal(await client.evaluate(`[...document.querySelectorAll('[role="dialog"]')].at(-1).innerText.split('账单').length-1`), 1, 'the cost explanation does not repeat the bill disclaimer');
  await wait(250);
  await client.screenshot(path.join(output, 'desktop-single-price-help.png'));
  await client.key('Escape');
  assert.equal(await client.evaluate(`Boolean(${dialog}.querySelector('section[aria-label="会话信息"]')) && !(${summary('会话信息')})`), true, 'short session information stays visible without a disclosure');
  assert.equal(await client.evaluate(`[...${dialog}.querySelectorAll('dt')].find(el=>el.textContent==='任务时长').nextElementSibling.textContent`), '19分', 'recorded timing has no redundant suffix');
  await client.click(help('任务时长说明'));
  await until(() => client.evaluate(`document.body.innerText.includes('包含首 Token 等待、思考和工具执行')`), 'task timing source and meaning on demand');
  await client.key('Escape');
  await until(() => client.evaluate(`!document.body.innerText.includes('包含首 Token 等待、思考和工具执行')`), 'timing help dismiss');
  checks.push('session-information-visible-with-task-timing-explanation-on-demand');
  for (const hidden of ['standard', '吞吐按有效请求样本估算', '未记录的指标', '不代表会话全生命周期', '匹配方式与规则']) assert.equal((await text(client)).includes(hidden), false, hidden + ' should be on demand');
  checks.push('single-model-no-duplicate-total-default-tier-or-permanent-explanations');
  checks.push('compact-wide-information-activity-grid-and-single-pricing-basis');
  checks.push('desktop-target-autoopens-own-scope-with-four-header-actions');
  await noOverflow(client, 'wide dialog overflow');
  await client.screenshot(path.join(output, 'desktop-light.png'));
  await client.click(help('响应表现说明'));
  await until(() => client.evaluate(`document.body.innerText.includes('吞吐按有效请求样本估算') && document.body.innerText.includes('33.4 s')`), 'performance explanation and samples on demand');
  await wait(250);
  await client.screenshot(path.join(output, 'desktop-help.png'));
  await client.key('Escape');
  await until(() => client.evaluate(`!document.body.innerText.includes('吞吐按有效请求样本估算')
    && Boolean(${dialog}) && document.activeElement?.getAttribute('aria-label')==='响应表现说明'`), 'help dismisses and restores focus');
  await client.click(help('已记录的活动说明'));
  await until(() => client.evaluate(`document.body.innerText.includes('未记录的指标')`), 'missing metrics on demand');
  await client.key('Escape');
  checks.push('click-help-discloses-samples-and-missing-metrics-escape-restores-focus');
  await until(() => client.evaluate(`!(${button('继续会话')}).disabled`), 'native actions ready');
  await client.click(button('继续会话'));
  assert.equal(await client.evaluate(`(${button('正在打开…')}).disabled && (${button('打开文件夹')}).disabled`), true);
  await client.click(button('正在打开…'), 'left', { force: true });
  await until(async () => (await text(client)).includes('已打开终端'), 'resume feedback');
  assert.deepEqual(actionCalls, [{ source: 'codex', sessionId: 'fixture-root', action: 'resume' }]);
  await client.click(button('打开文件夹'));
  await until(async () => (await text(client)).includes('已打开项目目录'), 'directory feedback');
  assert.equal(actionCalls.length, 2);
  assert.equal(actionCalls[1].action, 'open-directory');
  actionFailure = true;
  await client.click(button('继续会话'));
  await until(async () => (await text(client)).includes('未找到此 Agent 的命令行程序'), 'native error feedback');
  assert.equal(await client.evaluate(`(${button('继续会话')}).disabled`), false);
  actionFailure = false;
  checks.push('desktop-native-actions-token-body-pending-deduplication-success-and-error');
  await client.click(button('仅本会话'));
  await until(async () => !(await text(client)).includes('≥ $9.9'), 'own scope');
  assert.ok((await text(client)).includes('$6'));
  await client.click(button('含关联会话'));
  await until(async () => (await text(client)).includes('≥ $9.9'), 'thread scope');
  assert.deepEqual(await client.evaluate(`[...${dialog}.querySelector('table tbody tr:last-child').cells].map(cell=>cell.innerText)`), ['合计', '2,110万', '21.1万', '2,068万', '0', '21.1万\n其中推理: 6.33万', '333', '≥ $9.9']);
  assert.equal(await client.evaluate(`${dialog}.querySelector('section[aria-label="响应表现"] dl').innerText`), ownPerformance);
  assert.equal(await client.evaluate(`${dialog}.querySelector('section[aria-label="已记录的活动"] dl').innerText`), ownActivity);
  assert.ok((await text(client)).includes('fast'));
  assert.ok(!(await text(client)).includes('standard'));
  assert.equal(await client.evaluate(`getComputedStyle(${dialog}.querySelector('table tbody tr:last-child')).backgroundColor`), 'rgba(0, 0, 0, 0)');
  await client.screenshot(path.join(output, 'desktop-multiple.png'));
  await client.evaluate(`${dialog}.querySelector('table tbody tr:last-child').scrollIntoView({block:'nearest'}); true`);
  await client.screenshot(path.join(output, 'desktop-model-table.png'));
  checks.push('scope-switch-updates-totals');
  await client.click(button('复制恢复命令'));
  await until(() => clipboard.readText() === 'codex resume fixture-root', 'resume clipboard');
  await until(() => client.evaluate(`document.body.innerText.includes('复制恢复命令 · 已复制')`), 'copy toast');
  assert.equal(await client.evaluate(`${dialog}.querySelector('.modal__header').innerText.includes('已复制')`), false);
  await until(() => client.evaluate(`!document.body.innerText.includes('复制恢复命令 · 已复制')`), 'copy toast auto dismisses');
  clipboard.clear();
  await client.click(button('复制项目路径'));
  await until(() => clipboard.readText().length > 0, 'directory clipboard');
  assert.equal(clipboard.readText(), fixtureClipboardDirectory, 'copy a regular drive path from namespaced metadata');
  await until(() => client.evaluate(`document.body.innerText.includes('复制项目路径 · 已复制')`), 'path toast appears');
  await until(() => client.evaluate(`!document.body.innerText.includes('复制项目路径 · 已复制')`), 'path toast auto dismisses before later overlay checks');
  checks.push('top-level-command-and-path-copy-with-transient-toast');
  assert.equal(await client.evaluate(`${dialog}.querySelectorAll('table tbody tr').length`), 3);
  assert.equal(await client.evaluate(`Boolean(${summary('已记录的活动')})`), false);
  assert.equal(await client.evaluate(`Boolean(${summary('会话信息')})`), false);
  assert.ok((await text(client)).includes('记录不全'));
  assert.equal(await client.evaluate(`Boolean(${summary('查看计算依据')})`), false, 'global technical evidence disclosure has been removed');
  await client.click(modelToggle);
  assert.ok((await text(client)).includes('用量与计价明细'));
  assert.equal((await text(client)).includes('匹配模型'), false);
  await client.click(modelToggle);
  await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
  await until(() => client.evaluate(`document.querySelectorAll('[role="dialog"]').length===1 && !document.querySelector('[role="tooltip"]')`), 'pricing help and hover label dismiss');
  assert.ok(!(await text(client)).includes(fixtureDirectory));
  assert.ok(!(await text(client)).includes('fixture-root'));
  assert.ok(!(await text(client)).includes('codex resume'));
  assert.equal(await client.evaluate(`Boolean(${dialog}.querySelector('code'))`), false);
  checks.push('visible-model-table-activity-and-no-redundant-identifiers-paths-or-command');
  await client.evaluate(`${dialog}.querySelector('section[aria-label="会话信息"]').scrollIntoView({block:'end'}); true`);
  await client.screenshot(path.join(output, 'desktop-expanded.png'));
  await client.key('Escape');
  await until(() => client.evaluate(`!${dialog}`), 'escape close');
  await until(() => client.evaluate('document.activeElement?.getAttribute("aria-haspopup") === "dialog"'), 'focus returns after modal unmount');
  await client.key('Enter');
  await until(() => client.evaluate(`Boolean(${dialog})`), 'keyboard reopen');
  for (let i = 0; i < 12; i++) { await client.key('Tab'); assert.equal(await client.evaluate(`${dialog}.contains(document.activeElement)`), true); }
  checks.push('escape-return-focus-enter-reopen-and-tab-trap');
  await client.evaluate('document.documentElement.classList.add("dark"); true');
  await client.screenshot(path.join(output, 'desktop-dark.png'));
  await client.call('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: false });
  await wait(150);
  await noOverflow(client, '375px dialog overflow');
  assert.equal(await client.evaluate(`getComputedStyle(${dialog}.querySelector('section[aria-label="已记录的活动"] dl')).gridTemplateColumns.split(' ').length`), 2, 'narrow activity metrics use two columns');
  assert.equal(await client.evaluate(`getComputedStyle(${dialog}.querySelector('section[aria-label="会话信息"] dl')).gridTemplateColumns.split(' ').length`), 1, 'narrow session information keeps readable full-width rows');
  assert.equal(await client.evaluate(`(() => { const region=${dialog}.querySelector('[role="region"]'); return region.scrollWidth>region.clientWidth; })()`), true);
  await client.evaluate(`(() => { const region=${dialog}.querySelector('[role="region"]'); region.scrollIntoView({block:'center', inline:'nearest'}); region.focus({preventScroll:true}); return true; })()`);
  assert.equal(await client.evaluate(`document.activeElement === ${dialog}.querySelector('[role="region"]')`), true, 'table scroll region receives keyboard focus');
  await client.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39 });
  await client.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39 });
  await until(() => client.evaluate(`${dialog}.querySelector('[role="region"]').scrollLeft>0`), 'table scrolls with keyboard');
  await client.screenshot(path.join(output, 'desktop-narrow.png'));
  await client.click(modelToggle);
  await noOverflow(client, 'expanded pricing remains in the narrow table scroll region');
  await client.evaluate(`${dialog}.querySelector('[data-model-pricing]').scrollIntoView({block:'center'}); true`);
  await client.screenshot(path.join(output, 'desktop-model-expanded-narrow-dark.png'));
  await client.click(modelToggle);
  await client.click(help('模型与费用说明'));
  await until(() => client.evaluate(`document.body.innerText.includes('推理已包含在输出中')`), 'narrow help opens');
  await wait(250);
  assert.equal(await client.evaluate(`(() => { const dialogs=[...document.querySelectorAll('[role="dialog"]')], rect=dialogs.at(-1).getBoundingClientRect(); return rect.left>=0 && rect.top>=0 && rect.right<=innerWidth+1 && rect.bottom<=innerHeight+1; })()`), true, 'narrow help stays in viewport');
  await client.screenshot(path.join(output, 'desktop-narrow-help.png'));
  await client.key('Escape');
  await until(() => client.evaluate(`document.querySelectorAll('[role="dialog"]').length===1 && !document.body.innerText.includes('推理已包含在输出中')`), 'narrow help fully closes');
  assert.equal(await client.evaluate(`document.activeElement?.getAttribute('aria-label')==='模型与费用说明'`), true, 'narrow help returns focus');
  await client.click(help('费用说明'));
  await until(() => client.evaluate(`document.body.innerText.includes('不代表实际账单')`), 'concise cost help at 375px');
  await wait(250);
  assert.equal(await client.evaluate(`(() => { const p=[...document.querySelectorAll('[role="dialog"]')].at(-1), r=p.getBoundingClientRect(); return r.left>=0 && r.top>=0 && r.right<=innerWidth+1 && r.bottom<=innerHeight+1; })()`), true, 'direct pricing basis stays inside the narrow viewport');
  assert.equal(await client.evaluate(`(() => { const p=[...document.querySelectorAll('[role="dialog"]')].at(-1); return p.scrollHeight<=p.clientHeight+1 && !p.innerText.includes('匹配模型'); })()`), true, 'short cost help has no internal scroll or rate tables');
  await client.screenshot(path.join(output, 'desktop-single-price-help-narrow.png'));
  await client.key('Escape');
  await until(() => client.evaluate(`document.querySelectorAll('[role="dialog"]').length===1`), 'narrow pricing basis dismisses');
  checks.push('desktop-dark-and-375px-bounded-keyboard-scrollable-table');
  await client.call('Emulation.clearDeviceMetricsOverride');
  await wait(150);
  assert.equal(await client.evaluate(`(() => { const el=[...${dialog}.querySelectorAll('button')].find(el=>el.getAttribute('aria-label')==='关闭会话详情'), r=el.getBoundingClientRect(), hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2); return el.contains(hit); })()`), true, 'close button is unobstructed after viewport reset');
  await client.click(`[...${dialog}.querySelectorAll('button')].find(el=>el.getAttribute('aria-label')==='关闭会话详情')`);
  await until(() => client.evaluate(`!${dialog}`), 'close before repeated notification');
  navigation = { navigationId: 'fixture-notice-2', source: 'codex', sessionId: 'fixture-root' };
  window.webContents.send('dsh-pet:navigation');
  window.webContents.send('notifications:navigation');
  await until(() => client.evaluate(`Boolean(${dialog})`), 'repeated notification');
  await wait(250);
  checks.push('repeat-notification-reopens-dialog');
  const desktopOriginalUrl = window.webContents.getURL();
  const priceLink = `[...${dialog}.querySelectorAll('a')].find(el=>el.textContent==='查看模型参考价')`;
  assert.equal(await client.evaluate(`(${priceLink}).target`), '_blank');
  await client.evaluate(`(${priceLink}).scrollIntoView({block:'center'}); true`);
  const desktopScroll = await client.evaluate(`${dialog}.querySelector('.modal__body').scrollTop`);
  updateReferencePricingTheme(window, 'dark');
  const desktopReferenceCreated = new Promise(resolve => window.webContents.once('did-create-window', resolve));
  await client.click(priceLink);
  const reference = await desktopReferenceCreated; windows.push(reference);
  const referenceClient = await connect(reference);
  await until(() => referenceClient.evaluate(`document.body.innerText.includes('本会话模型（1）') && document.body.innerText.includes('gpt-fixture-model-with-a-long-name')`), 'desktop session pricing selection in independent window');
  assert.equal(window.webContents.getURL(), desktopOriginalUrl);
  assert.equal(await client.evaluate(`Boolean(${dialog})`), true);
  assert.equal(await client.evaluate(`${dialog}.querySelector('.modal__body').scrollTop`), desktopScroll);
  assert.equal(await referenceClient.evaluate('typeof window.tud.api.request'), 'function');
  assert.equal(await referenceClient.evaluate(`document.body.innerText.includes('unrelated-model') || document.body.innerText.includes('unpriced-fixture-model')`), false);
  assert.equal(await referenceClient.evaluate(`window.opener === null`), true);
  assert.equal(reference.getBackgroundColor().toLowerCase(), '#050607', 'new reference chrome uses the current theme');
  updateReferencePricingTheme(window, 'light');
  assert.equal(reference.getBackgroundColor().toLowerCase(), '#f5f5f5', 'existing reference chrome follows theme changes');
  await referenceClient.screenshot(path.join(output, 'desktop-pricing.png'));
  await referenceClient.evaluate('window.tud.toggleMaximize(); true');
  await until(async () => reference.isMaximized(), 'reference window maximizes itself');
  assert.equal(window.isMaximized(), false);
  reference.unmaximize();
  await referenceClient.evaluate('window.tud.minimize(); true');
  await until(async () => reference.isMinimized(), 'reference window minimizes itself');
  assert.equal(window.isMinimized(), false);
  reference.restore();
  const referenceClosed = new Promise(resolve => reference.once('closed', resolve));
  await Promise.race([referenceClient.evaluate('window.tud.close(); true'), referenceClosed]);
  await until(async () => reference.isDestroyed(), 'reference window closes itself');
  assert.equal(window.isDestroyed(), false);
  assert.equal(await client.evaluate(`Boolean(${dialog})`), true);
  checks.push('desktop-reference-window-keeps-session-and-ipc-with-independent-window-controls');
  await client.click(button('含关联会话'));
  assert.equal(await client.evaluate(`Boolean(${summary('子代理')}) || Boolean(${summary('分叉会话')})`), false, 'single-member groups do not need another disclosure');
  const childLink = `[...${dialog}.querySelectorAll('button')].find(el=>el.textContent===${JSON.stringify(child.sessionTitle)})`;
  assert.equal(await client.evaluate(`Boolean(${childLink}) && (${childLink}).closest('li').textContent.includes('reviewer') && !${dialog}.innerText.includes('查看该会话的已采集历史')`), true);
  assert.equal(await client.evaluate(`(() => { const row=(${childLink}).closest('li'); return getComputedStyle(row).gridTemplateColumns.split(' ').length===4; })()`), true, 'related names, roles, tokens and costs use four wide columns');
  await client.screenshot(path.join(output, 'desktop-related.png'));
  await client.call('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: false });
  await noOverflow(client, 'related identities wrap within the narrow dialog');
  assert.equal(await client.evaluate(`(() => { const link=${childLink}, role=[...link.closest('li').querySelectorAll('span')].find(el=>el.textContent==='reviewer'); return role.getBoundingClientRect().top>=link.getBoundingClientRect().bottom; })()`), true, 'the role moves below the related name at narrow widths');
  await client.screenshot(path.join(output, 'desktop-related-narrow.png'));
  await client.call('Emulation.clearDeviceMetricsOverride');
  const beforeChildUrl = window.webContents.getURL();
  const beforeChildCalls = activityCalls.length;
  // macOS 13.7.4 can provide AbortSignal.timeout without AbortSignal.any.
  assert.equal(await client.evaluate(`delete AbortSignal.any; typeof AbortSignal.any`), 'undefined');
  await client.evaluate(`(${childLink}).focus(); true`);
  await until(async () => activityCalls.length > beforeChildCalls, 'keyboard focus prefetches related details');
  const parentScroll = await client.evaluate(`${dialog}.querySelector('.modal__body').scrollTop`);
  await client.key('Enter');
  await until(() => client.evaluate(`${dialog}?.getAttribute('aria-label')===${JSON.stringify(child.sessionTitle)}`), 'agent name opens child within the same modal');
  const activeFrame = `${dialog}.querySelector('[data-session-frame]:not([hidden])')`;
  await until(() => client.evaluate(`Boolean(${activeFrame}?.querySelector('table'))`), 'full child details');
  assert.equal(window.webContents.getURL(), beforeChildUrl);
  assert.equal(await client.evaluate('document.querySelectorAll("[role=dialog]").length'), 1);
  assert.equal(activityCalls.length, beforeChildCalls + 1, 'prefetch and click share one request');
  checks.push('desktop-related-detail-without-abort-signal-any');
  const childQuery = new URLSearchParams(activityCalls.at(-1));
  assert.equal(childQuery.get('fromDate'), '2026-10-01');
  assert.equal(childQuery.get('toDate'), '2026-10-25');
  await client.screenshot(path.join(output, 'desktop-child-inline.png'));
  await client.click(`[...${activeFrame}.querySelectorAll('button')].find(el=>el.textContent.trim()==='含关联会话')`);
  await client.click(`[...${activeFrame}.querySelectorAll('button')].find(el=>el.textContent===${JSON.stringify(fork.sessionTitle)})`);
  await until(() => client.evaluate(`${dialog}?.getAttribute('aria-label')===${JSON.stringify(fork.sessionTitle)}`), 'nested descendant details');
  await client.click(`[...${activeFrame}.querySelectorAll('button')].find(el=>el.textContent.trim()==='返回上一会话')`);
  await until(() => client.evaluate(`${dialog}?.getAttribute('aria-label')===${JSON.stringify(child.sessionTitle)}`), 'nested return to child');
  assert.equal(await client.evaluate(`${activeFrame}.innerText.includes('≥ $3.9')`), true, 'child thread scope survives nested return');
  await client.click(`[...${activeFrame}.querySelectorAll('button')].find(el=>el.textContent.trim()==='返回上一会话')`);
  await until(() => client.evaluate(`${dialog}?.getAttribute('aria-label')===${JSON.stringify(title)}`), 'return to parent');
  assert.equal(await client.evaluate(`document.activeElement?.textContent`), child.sessionTitle);
  assert.equal(await client.evaluate(`${dialog}.querySelector('.modal__body').scrollTop`), parentScroll, 'parent scroll position survives nested navigation');
  assert.ok((await text(client)).includes('≥ $9.9'), 'parent thread scope survives return');
  const sibling = `[...${dialog}.querySelectorAll('button')].find(el=>el.textContent===${JSON.stringify(fork.sessionTitle)})`;
  await client.click(sibling);
  await until(() => client.evaluate(`${dialog}?.getAttribute('aria-label')===${JSON.stringify(fork.sessionTitle)}`), 'sibling details');
  assert.equal(activityCalls.length, beforeChildCalls + 1, 'one source reading caches siblings');
  await client.click(button('返回上一会话'));
  const sessionReferenceCreated = new Promise(resolve => window.webContents.once('did-create-window', resolve));
  await client.click(`[...${dialog}.querySelectorAll('a[target="_blank"]')].find(el=>el.getAttribute('aria-label')===${JSON.stringify('独立打开 ' + child.sessionTitle)})`);
  const sessionReference = await sessionReferenceCreated; windows.push(sessionReference);
  const sessionReferenceClient = await connect(sessionReference);
  await until(() => sessionReferenceClient.evaluate(`document.querySelector('[role=dialog]')?.getAttribute('aria-label')===${JSON.stringify(child.sessionTitle)}`), 'independent session window opens details');
  assert.equal(await sessionReferenceClient.evaluate('typeof window.tud.api.request'), 'function');
  assert.equal(window.webContents.getURL(), beforeChildUrl);
  assert.equal(await client.evaluate(`${dialog}?.getAttribute('aria-label')`), title);
  assert.ok(sessionReference.webContents.getURL().includes('sessionPeriod=selected'));
  sessionReference.destroy();
  checks.push('inline-child-prefetch-back-sibling-cache-and-independent-ipc-window');
  const reloadParent = async focus => {
    await client.click(`[...${dialog}.querySelectorAll('button')].find(el=>el.getAttribute('aria-label')==='关闭会话详情')`);
    await until(() => client.evaluate(`!${dialog}`), 'dispose the previous detail cache');
    await window.loadFile(path.join(desktop, 'out/renderer/index.html'), { hash: `/sessions?sessionSource=codex&sessionId=fixture-root&sessionFocus=${focus}` });
    await until(() => client.evaluate(`${dialog}?.getAttribute('aria-label')===${JSON.stringify(title)}`), 'fresh parent detail');
    await client.click(button('含关联会话'));
  };
  detailFailure = true;
  await reloadParent('failure');
  await client.click(childLink);
  await until(async () => (await text(client)).includes('会话详情读取失败'), 'related failure');
  assert.equal(await client.evaluate(`Boolean(${activeFrame}.querySelector('button'))`), true, 'failure keeps a back button');
  detailFailure = false;
  await client.click(button('重试'));
  await until(() => client.evaluate(`Boolean(${activeFrame}.querySelector('table'))`), 'retry related details');
  await client.click(button('返回上一会话'));
  assert.ok((await text(client)).includes('≥ $9.9'));
  detailMissing = true;
  await reloadParent('missing');
  await client.click(childLink);
  await until(async () => (await text(client)).includes('当前期间未找到该会话'), 'missing related detail');
  await client.click(button('返回上一会话'));
  assert.equal(await client.evaluate(`${dialog}.getAttribute('aria-label')`), title);
  detailMissing = false;
  detailDelay = 650;
  await reloadParent('late');
  await client.click(childLink);
  await until(() => client.evaluate(`${dialog}?.getAttribute('aria-label')===${JSON.stringify(child.sessionTitle)}`), 'loading related details');
  await client.click(button('返回上一会话'));
  await wait(850);
  assert.equal(await client.evaluate(`${dialog}.getAttribute('aria-label')`), title, 'late response cannot reopen a child after back');
  detailDelay = 0;
  checks.push('related-failure-retry-missing-back-and-late-response-guard');
  await window.loadFile(path.join(desktop, 'out/renderer/index.html'), { hash: '/sessions?sessionSource=codex&sessionId=fixture-tiered&sessionFocus=pricing-tiers' });
  await until(async () => (await text(client)).includes(tiered.sessionTitle), 'desktop applied pricing tiers');
  await checkPricingTiers(client, 'desktop');
  window.destroy();

  const dashboard = path.join(workspace, 'packages/dashboard/dist');
  server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/functions/')) { const chunks = []; for await (const chunk of req) chunks.push(chunk); const result = await api(req.url, { method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString() }); res.writeHead(result.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(result.body)); return; }
    const appRoute=url.pathname.startsWith('/desktop/');
    const desktopAsset=url.pathname.startsWith('/assets/') && (req.headers.referer?.includes('/desktop/') || !existsSync(path.join(dashboard,url.pathname)));
    const directory=appRoute || desktopAsset ? path.join(desktop,'out/renderer') : dashboard;
    const relative=appRoute ? decodeURIComponent(url.pathname).slice('/desktop/'.length) : ['/sessions','/pricing','/'].includes(url.pathname) ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const file = path.resolve(directory, relative);
    if (!file.startsWith(directory + path.sep)) { res.writeHead(403).end(); return; }
    try { const data = await readFile(file); res.writeHead(200, { 'Content-Type': ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' })[path.extname(file)] ?? 'application/octet-stream' }).end(data); } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const devWindow = new BrowserWindow({ width: 1080, height: 900, show: true, desktop: true, webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false } }); windows.push(devWindow);
  const devUrl = `${origin}/desktop/index.html#/sessions?sessionSource=codex&sessionId=fixture-root&sessionFocus=dev`;
  await devWindow.loadURL(devUrl);
  const devClient = await connect(devWindow);
  await until(() => devClient.evaluate(`Boolean(${dialog})`), 'desktop HTTP renderer detail');
  const devOriginalUrl = devWindow.webContents.getURL();
  const devReferenceCreated = new Promise(resolve => devWindow.webContents.once('did-create-window', resolve));
  await devClient.click(priceLink);
  const devReference = await devReferenceCreated; windows.push(devReference);
  const devPrice = await connect(devReference);
  await until(() => devPrice.evaluate(`document.body.innerText.includes('本会话模型（1）') && document.body.innerText.includes('gpt-fixture-model-with-a-long-name')`), 'desktop HTTP reference pricing');
  assert.equal(await devPrice.evaluate('typeof window.tud.api.request'), 'function');
  assert.equal(devWindow.webContents.getURL(), devOriginalUrl);
  assert.equal(await devClient.evaluate(`Boolean(${dialog})`), true);
  // The browser reads origin storage; Desktop's IPC locale does not initialize it.
  devReference.destroy(); devWindow.destroy();
  checks.push('desktop-http-renderer-reference-keeps-preload-and-original-detail');
  const browserWindow = new BrowserWindow({ width: 1080, height: 900, show: true, webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } }); windows.push(browserWindow);
  await browserWindow.loadURL(origin);
  await browserWindow.page.evaluate(()=>localStorage.setItem('quotern.locale.preference','zh-CN'));
  await browserWindow.loadURL(`${origin}/sessions`);
  const selectedBrowser = await connect(browserWindow);
  await until(() => selectedBrowser.evaluate(`Boolean(document.querySelector('button[aria-haspopup="dialog"]'))`), 'regular session list');
  assert.match(await selectedBrowser.evaluate('navigator.language'), /^en\b/i, 'browser fixture simulates the CI host language');
  assert.equal(await selectedBrowser.evaluate('document.documentElement.lang'), 'zh-CN', 'browser fixture language is independent of the host language');
  await selectedBrowser.click(`[...document.querySelectorAll('[data-session-trigger]')].find(el=>el.textContent.includes(${JSON.stringify(title)}))`);
  await until(() => selectedBrowser.evaluate(`Boolean(${dialog})`), 'regular selected period detail');
  await selectedBrowser.click(help('所选期间用量说明'));
  await until(() => selectedBrowser.evaluate(`document.body.innerText.includes('仅统计所选期间内的用量')`), 'regular selected period help');
  assert.equal(await selectedBrowser.evaluate(`(() => { const p=[...document.querySelectorAll('[role="dialog"]')].at(-1); return p.innerText.includes('北京时间（UTC+8）') && !p.innerText.includes('可能不涵盖会话全部历史'); })()`), true, 'regular period help does not explain notification history');
  await selectedBrowser.key('Escape');
  await until(() => selectedBrowser.evaluate('document.querySelectorAll("[role=dialog]").length===1'), 'selected period help closes');
  // Keep the pointer on the trigger past the 150 ms hover delay.
  await wait(200);
  assert.equal(await selectedBrowser.evaluate('document.querySelectorAll("[role=dialog]").length'), 1, 'a pending hover cannot reopen dismissed help');
  await selectedBrowser.click(button('含关联会话'));
  const seededCalls = activityCalls.length;
  await selectedBrowser.click(childLink);
  await until(() => selectedBrowser.evaluate(`${dialog}?.getAttribute('aria-label')===${JSON.stringify(child.sessionTitle)}`), 'browser uses existing full snapshot');
  assert.equal(activityCalls.length, seededCalls, 'opening cached child needs no activity request');
  await selectedBrowser.click(button('返回上一会话'));
  assert.ok((await text(selectedBrowser)).includes('≥ $9.9'));
  const browserSessionCreated = new Promise(resolve => browserWindow.webContents.once('did-create-window', resolve));
  await selectedBrowser.click(`[...${dialog}.querySelectorAll('a[target="_blank"]')].find(el=>el.getAttribute('aria-label')===${JSON.stringify('独立打开 ' + child.sessionTitle)})`);
  const browserSession = await browserSessionCreated; windows.push(browserSession);
  const browserSessionClient = await connect(browserSession);
  await until(() => browserSessionClient.evaluate(`document.querySelector('[role=dialog]')?.getAttribute('aria-label')===${JSON.stringify(child.sessionTitle)}`), 'browser independent child details');
  assert.equal(await browserSessionClient.evaluate('typeof window.tud'), 'undefined');
  assert.equal(await browserSessionClient.evaluate('window.opener === null'), true);
  assert.equal(await selectedBrowser.evaluate(`${dialog}.getAttribute('aria-label')`), title);
  browserSession.destroy();
  checks.push('browser-existing-snapshot-opens-child-without-request-and-restores-parent');
  selectedBrowser.close();
  await browserWindow.loadURL(`${origin}/sessions?sessionSource=codex&sessionId=fixture-root&sessionFocus=browser`);
  const browser = await connect(browserWindow);
  await until(() => browser.evaluate(`Boolean(${dialog})`), 'browser detail');
  await wait(250);
  await noOverflow(browser, 'browser wide overflow');
  await browser.screenshot(path.join(output, 'browser-light.png'));
  assert.equal(await browser.evaluate('typeof window.tud'), 'undefined');
  await browser.click(button('继续会话'));
  await until(async () => (await text(browser)).includes('已打开终端'), 'browser native action over HTTP');
  assert.equal(actionCalls.at(-1).source, 'codex');
  checks.push('browser-production-build-http-without-electron-bridge');
  const copyPaths = [
    [fixtureDirectory, fixtureClipboardDirectory],
    [String.raw`\\?\UNC\server\share\项目 文件`, String.raw`\\server\share\项目 文件`],
    [fixtureClipboardDirectory, fixtureClipboardDirectory],
    [String.raw`\\server\share\项目 文件`, String.raw`\\server\share\项目 文件`],
    ['/home/user/项目 文件', '/home/user/项目 文件'],
    [String.raw`\\?\Volume{fixture}\project`, String.raw`\\?\Volume{fixture}\project`],
  ];
  for (const [index, [directory, expected]] of copyPaths.entries()) {
    fixtureDirectory = directory;
    await browserWindow.loadURL(`${origin}/sessions?sessionSource=codex&sessionId=fixture-root&sessionFocus=copy-${index}`);
    await until(() => browser.evaluate(`Boolean(${button('复制项目路径')}) && !(${button('复制项目路径')}).disabled`), 'copy path ready');
    if (index === 0) {
      // Exercise the same hit-test blocking used by Toast view transitions.
      assert.equal(await browser.evaluate(`(() => {
        const style=document.createElement('style');
        style.textContent='::view-transition-group(smoke-input),::view-transition-old(smoke-input),::view-transition-new(smoke-input){animation-duration:400ms}';
        document.head.append(style);
        document.documentElement.style.viewTransitionName='smoke-input';
        const transition=document.startViewTransition(()=>{document.documentElement.dataset.smokeTransition='copy';});
        return transition.ready.then(()=>{const el=(${button('复制项目路径')}),r=el.getBoundingClientRect();return !el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));});
      })()`), true, 'the regression fixture must block pointer input during its transition');
    }
    clipboard.clear();
    await browser.click(button('复制项目路径'));
    await until(() => clipboard.readText().length > 0, 'browser directory clipboard');
    assert.equal(clipboard.readText(), expected, 'copy path from ' + directory);
  }
  fixtureDirectory = copyPaths[0][0];
  checks.push('browser-copy-waits-for-view-transition-input-target');
  checks.push('browser-copy-normalizes-drive-and-unc-paths-and-preserves-other-paths');
  await browser.call('Emulation.setDeviceMetricsOverride', { width: 320, height: 760, deviceScaleFactor: 1, mobile: false });
  await noOverflow(browser, '320px browser overflow');
  await browser.screenshot(path.join(output, 'browser-320.png'));
  checks.push('browser-320px-no-horizontal-overflow');
  await browser.call('Emulation.setDeviceMetricsOverride', { width: 320, height: 480, deviceScaleFactor: 1, mobile: false });
  await wait(100);
  await browser.screenshot(path.join(output, 'browser-short.png'));
  assert.equal(await browser.evaluate(`(() => { const d=${dialog}, header=d.querySelector('.modal__header'), body=d.querySelector('.modal__body'); return Boolean(header && body && body.clientHeight >= 60 && [...header.querySelectorAll('button')].every(el=>{const r=el.getBoundingClientRect(); return r.top>=0 && r.bottom<=innerHeight;})); })()`), true, 'short viewport keeps actions visible and a usable body scroll area');
  checks.push('short-viewport-header-actions-and-body-remain-accessible');
  await browser.call('Emulation.clearDeviceMetricsOverride');
  await browser.evaluate('localStorage.setItem("quotern.locale.preference", "en"); true');
  directoryFailure = true;
  await browserWindow.loadURL(`${origin}/sessions?sessionSource=codex&sessionId=fixture-empty&sessionFocus=empty`);
  await until(async () => (await text(browser)).includes(empty.sessionTitle), 'unknown fixture');
  assert.ok((await text(browser)).includes('No valid samples'));
  assert.equal(await browser.evaluate(`${dialog}.querySelectorAll('table').length`), 0, 'no model rows means no empty eight-column table');
  assert.equal(await browser.evaluate(`${dialog}.querySelector('section[aria-label="Response performance"]').innerText.split('No valid samples').length-1`), 1, 'both missing performance metrics share one empty state');
  assert.equal(await browser.evaluate(`Boolean(${help('About Usage scope')})`), false, 'no descendants means no fixed scope label or irrelevant scope help');
  await until(() => browser.evaluate(`Boolean(${button('Retry')})`), 'directory retry available');
  directoryFailure = false;
  await browser.click(button('Retry'));
  await until(() => browser.evaluate(`!(${button('Copy project path')}).disabled`), 'directory retry');
  await browser.click(button('Copy resume command'));
  await until(() => clipboard.readText() === 'codex resume fixture-empty', 'runtime command without insights');
  await browser.screenshot(path.join(output, 'browser-missing.png'));
  checks.push('english-no-insights-no-models-unknown-usage-and-directory-retry');
  const openFixture = async row => {
    await browserWindow.loadURL(`${origin}/sessions?sessionSource=codex&sessionId=${row.sessionId}&sessionFocus=${row.sessionId}`);
    await until(async () => (await text(browser)).includes(row.sessionTitle), row.sessionTitle);
    await wait(250);
  };
  for (const [row, total, cost] of [[emptyKnown, '1K', '$6'], [emptySubtotal, '1K', '≥ $1.5'], [emptyZero, '0', '$0']]) {
    await openFixture(row);
    if (row === emptySubtotal) await browser.click(button('With related sessions'));
    assert.equal(await browser.evaluate(`${dialog}.querySelectorAll('table').length`), 0);
    assert.deepEqual(await browser.evaluate(`[...${dialog}.querySelector('section[aria-label="Usage summary"] > dl').querySelectorAll('dd')].map(el=>el.innerText)`), [total, cost]);
    assert.equal(await browser.evaluate(`Boolean(${help('About Usage scope')})`), row === emptySubtotal);
    if (row === emptyKnown) {
      assert.equal(await browser.evaluate(`[...${dialog}.querySelectorAll('a')].some(el=>el.textContent==='View model reference prices' && el.href.includes('known-model-without-details'))`), true);
      await browser.call('Emulation.setDeviceMetricsOverride', { width: 320, height: 760, deviceScaleFactor: 1, mobile: false });
      await noOverflow(browser, 'empty model status stays compact at 320px');
      await browser.screenshot(path.join(output, 'browser-empty-known-narrow.png'));
      await browser.call('Emulation.clearDeviceMetricsOverride');
      await until(() => browser.evaluate('innerWidth>=1000'), 'browser viewport restored before help interaction');
      await wait(150);
    }
    if (row !== emptyZero) {
      await browser.click(help('About Models and costs'));
      await until(() => browser.evaluate(`document.body.innerText.includes('1K additional tokens have no model details.')`), 'model allocation stays available without a table');
      assert.equal(await browser.evaluate(`document.body.innerText.includes(${JSON.stringify('Source session cost is not allocated to models: ' + (row === emptySubtotal ? '$0' : '$6'))})`), true);
      await browser.key('Escape');
    }
  }
  checks.push('no-model-known-unknown-zero-subtotal-and-unallocated-cost-remain-distinct');
  for (const [row, missing] of [[zeroPerformance, 0], [partialPerformance, 1]]) {
    await openFixture(row);
    const performanceText = await browser.evaluate(`${dialog}.querySelector('section[aria-label="Response performance"]').innerText`);
    assert.equal(performanceText.includes('≈ 0 tok/s'), true);
    assert.equal(performanceText.split('No valid samples').length-1, missing);
    if (!missing) assert.equal(performanceText.includes('0 s'), true);
  }
  checks.push('valid-zero-performance-and-single-missing-metric-are-preserved');
  await openFixture(multi);
  await browser.click(button('With related sessions'));
  assert.equal(await browser.evaluate(`Boolean(${summary('Subagents')}) && !(${summary('Subagents')}).parentElement.open`), true);
  assert.equal((await text(browser)).includes(child.sessionTitle), false);
  await browser.click(summary('Subagents'));
  assert.equal((await text(browser)).includes(child.sessionTitle), true);
  assert.equal((await text(browser)).includes(multi.insights.relatedUsage[1].sessionTitle), true);
  assert.equal(await browser.evaluate(`(() => { const list=(${summary('Subagents')}).parentElement.querySelector('ul'); return list.children.length===2 && [...list.children].every(row=>getComputedStyle(row).gridTemplateColumns.split(' ').length===4); })()`), true, 'expanded members retain all four columns');
  await browser.screenshot(path.join(output, 'browser-multiple-related.png'));
  await browser.call('Emulation.setDeviceMetricsOverride', { width: 320, height: 760, deviceScaleFactor: 1, mobile: false });
  await noOverflow(browser, 'multiple related members at 320px');
  await browser.evaluate(`(${summary('Subagents')}).scrollIntoView({block:'start'}); true`);
  await browser.screenshot(path.join(output, 'browser-multiple-related-narrow.png'));
  await browser.call('Emulation.clearDeviceMetricsOverride');
  await browser.click(childLink);
  await until(() => browser.evaluate(`${dialog}?.getAttribute('aria-label')===${JSON.stringify(child.sessionTitle)} && Boolean(${activeFrame}.querySelector('table'))`), 'child from expanded parent group');
  await browser.click(button('Back to previous session'));
  await until(() => browser.evaluate(`${dialog}?.getAttribute('aria-label')===${JSON.stringify(multi.sessionTitle)}`), 'return to expanded group');
  assert.equal(await browser.evaluate(`(${summary('Subagents')}).parentElement.open`), true, 'native related group disclosure remains open after returning');
  checks.push('multiple-related-members-keep-disclosure-and-all-history-links');
  await openFixture(legacy);
  assert.equal((await text(browser)).includes('Related details are unavailable'), true);
  assert.equal((await text(browser)).includes('≥ $9.9'), true);
  assert.equal(await browser.evaluate(`Boolean(${help('About Usage scope')}) && !(${button('With related sessions')})`), true);
  checks.push('old-runtime-related-totals-and-scope-explanation-remain-available');
  await openFixture(multiplePrices);
  await browser.click(button('With related sessions'));
  assert.equal(await browser.evaluate(`${dialog}.querySelectorAll('table tbody tr').length`), 1, 'identical model names still combine');
  assert.equal(await browser.evaluate(`(${modelToggle}).getAttribute('aria-expanded')`), 'false', 'multiple pricing records are collapsed within their model');
  await browser.click(modelToggle);
  assert.equal(await browser.evaluate(`(() => { const rows=[...${dialog}.querySelector('[data-model-pricing] tbody').rows].filter(row=>row.cells[0].textContent==='Uncached input'); return rows.length===1 && rows[0].cells[2].textContent.includes('$2 / $3') && rows[0].cells[3].textContent==='—'; })()`), true, 'old runtime reference rates merge categories without claiming item costs');
  await browser.click(`${dialog}.querySelector('[data-pricing-rate="input"]')`);
  await until(() => browser.evaluate(`Boolean(document.querySelector('[data-pricing-tiers="input"]'))`), 'legacy rate details');
  assert.equal(await browser.evaluate(`document.querySelector('[data-pricing-tiers]').innerText.includes('Conditions not recorded')`), true, 'legacy prices do not invent context or speed conditions');
  await browser.key('Escape');
  assert.equal(await browser.evaluate(`document.body.innerText.includes('fixture-overlay') || document.body.innerText.includes('Matching method')`), false);
  assert.equal(await browser.evaluate(`document.querySelectorAll('[role="dialog"]').length`), 1, 'calculation details use the main body rather than another popover');
  await browser.screenshot(path.join(output, 'browser-model-multiple-rates.png'));
  checks.push('multiple-rates-expand-next-to-model-without-technical-evidence');
  await openFixture(priced);
  await browser.click(modelToggle);
  assert.deepEqual(await browser.evaluate(`[...${dialog}.querySelector('[data-model-pricing] tbody').rows].map(row=>[...row.cells].map(cell=>cell.innerText))`), [['Uncached input','1M','$2','$2'], ['Cache read','500K','$0.1','$0.05'], ['Cache writes','0','$2.5','$0'], ['Output including reasoning','100K','$10','$1']]);
  assert.equal((await text(browser)).includes('Verifiable item costs were not recorded'), false);
  await browser.screenshot(path.join(output, 'browser-model-item-costs.png'));
  await browser.call('Emulation.setDeviceMetricsOverride', { width: 320, height: 760, deviceScaleFactor: 1, mobile: false });
  await noOverflow(browser, 'verifiable item costs remain contained at 320px');
  await browser.evaluate(`${dialog}.querySelector('[data-model-pricing]').scrollIntoView({block:'center'}); true`);
  await browser.screenshot(path.join(output, 'browser-model-item-costs-narrow.png'));
  await browser.call('Emulation.clearDeviceMetricsOverride');
  await browser.evaluate('localStorage.setItem("quotern.locale.preference", "zh-CN"); localStorage.setItem("quotern-token-unit-mode", "international"); true');
  await openFixture(priced);
  await browser.click(modelToggle);
  assert.equal(await browser.evaluate(`${dialog}.querySelector('[data-model-pricing] tbody tr').cells[1].innerText`), '1M', 'expanded usage respects international units in Chinese');
  await browser.evaluate('localStorage.setItem("quotern-token-unit-mode", "localized"); true');
  await openFixture(priced);
  await browser.click(modelToggle);
  assert.equal(await browser.evaluate(`${dialog}.querySelector('[data-model-pricing] tbody tr').cells[1].innerText`), '100万', 'saved localized units also apply to expanded quantities');
  assert.equal(await browser.evaluate(`${dialog}.querySelector('[data-model-pricing] tbody tr').cells[2].innerText`), '$2', 'fixed per-million rates do not change with quantity preferences');
  await browser.screenshot(path.join(output, 'browser-model-item-costs-zh.png'));
  await browser.evaluate('localStorage.setItem("quotern.locale.preference", "en"); true');
  await openFixture(partialPriced);
  await browser.click(modelToggle);
  assert.deepEqual(await browser.evaluate(`[...${dialog}.querySelector('[data-model-pricing] tbody').rows].filter(row=>row.cells[0].textContent==='Cache writes').map(row=>[...row.cells].map(cell=>cell.innerText))`), [['Cache writes','300K','$1.25 / $2','≥ $0.35']]);
  await browser.click(`${dialog}.querySelector('[data-pricing-rate="cache_write"]')`);
  await until(() => browser.evaluate(`Boolean(document.querySelector('[data-pricing-tiers="cache_write"]'))`), 'cache lifetime tiers');
  assert.equal(await browser.evaluate(`document.querySelector('[data-pricing-tiers]').innerText.includes('Cache write (5 min)') && document.querySelector('[data-pricing-tiers]').innerText.includes('Cache write (1 hour)')`), true);
  await browser.key('Escape');
  assert.ok((await text(browser)).includes('Some costs cannot be broken down'));
  checks.push('cache-lifetimes-partial-item-costs-and-saved-token-unit-preferences');
  await openFixture(recorded);
  await browser.click(modelToggle);
  assert.equal(await browser.evaluate(`[...${dialog}.querySelector('[data-model-pricing] tbody').rows].every(row=>row.cells[3].textContent==='—')`), true);
  assert.ok((await text(browser)).includes('$7'));
  checks.push('item-quantity-rate-cost-chain-and-reported-total-remain-distinct');
  await openFixture(tiered);
  await checkPricingTiers(browser, 'browser');
  for (const [language, longLabel] of [['zh-CN','长上下文'], ['ja','長いコンテキスト'], ['ko','긴 컨텍스트'], ['en','Long context']]) {
    await browser.evaluate(`localStorage.setItem('quotern.locale.preference',${JSON.stringify(language)}); localStorage.setItem('quotern-token-unit-mode','international'); true`);
    await openFixture(tiered);
    await browser.click(modelToggle);
    await browser.click(`${dialog}.querySelector('[data-pricing-rate="input"]')`);
    await until(() => browser.evaluate(`document.querySelector('[data-pricing-tiers]')?.innerText.includes(${JSON.stringify(longLabel)})`), 'translated applied conditions');
    if (language === 'zh-CN') {
      await browser.evaluate(`localStorage.setItem('quotern-token-unit-mode','localized'); window.dispatchEvent(new StorageEvent('storage',{key:'quotern-token-unit-mode',newValue:'localized'})); true`);
      await until(() => browser.evaluate(`document.querySelector('[data-pricing-tiers]')?.innerText.includes('27.2万')`), 'open tier view updates token units');
      assert.equal(await browser.evaluate(`[...document.querySelector('[data-pricing-tiers] tbody').rows].filter(row=>row.cells[2].innerText==='$4').length`), 2, 'rate units stay fixed while request thresholds follow display preferences');
      await browser.screenshot(path.join(output, 'browser-pricing-tiers-zh-localized.png'));
    }
    await browser.key('Escape');
  }
  checks.push('pricing-conditions-four-locales-and-live-token-unit-preference');
  await openFixture(unknownModel);
  assert.equal(await browser.evaluate(`${dialog}.querySelectorAll('table tbody tr').length>=1`), true, 'a recorded unknown model is still a model row');
  assert.equal(await browser.evaluate(`${dialog}.querySelector('table tbody tr').cells[0].innerText`), 'unknown');
  await openFixture(largeActivity);
  await browser.call('Emulation.setDeviceMetricsOverride', { width: 320, height: 760, deviceScaleFactor: 1, mobile: false });
  assert.equal(await browser.evaluate(`${dialog}.querySelector('section[aria-label="Recorded activity"]').innerText.includes('9,007,199,254,740,991')`), true);
  await browser.evaluate(`${dialog}.querySelector('section[aria-label="Recorded activity"]').scrollIntoView({block:'center'}); true`);
  await noOverflow(browser, 'large activity values and long scope labels remain within compact columns');
  assert.equal(await browser.evaluate(`(() => { const value=[...${dialog}.querySelector('section[aria-label="Recorded activity"]').querySelectorAll('dd')].find(el=>el.textContent==='9,007,199,254,740,991'); const range=document.createRange(); range.selectNodeContents(value); return range.getClientRects().length; })()`), 1, 'a long count remains readable on one line at 320px');
  await browser.screenshot(path.join(output, 'browser-large-activity-narrow.png'));
  await browser.call('Emulation.setDeviceMetricsOverride', { width: 700, height: 760, deviceScaleFactor: 1, mobile: false });
  await noOverflow(browser, 'large activity values remain within medium-width columns');
  assert.equal(await browser.evaluate(`(() => { const value=[...${dialog}.querySelector('section[aria-label="Recorded activity"]').querySelectorAll('dd')].find(el=>el.textContent==='9,007,199,254,740,991'); const range=document.createRange(); range.selectNodeContents(value); return range.getClientRects().length; })()`), 1, 'a long count remains readable at 700px');
  await browser.call('Emulation.clearDeviceMetricsOverride');
  checks.push('unknown-model-rows-and-large-narrow-activity-values-are-retained');
  await browserWindow.loadURL(`${origin}/sessions?sessionSource=codex&sessionId=fixture-unassigned&sessionFocus=unassigned`);
  await until(async () => (await text(browser)).includes(unassigned.sessionTitle), 'unassigned fixture');
  assert.ok((await text(browser)).includes('19m · Estimated'));
  assert.deepEqual(await browser.evaluate(`[...${dialog}.querySelector('table tbody tr:last-child').cells].map(cell=>cell.innerText)`), ['Total', '1K', '—', '—', '—', '—\nOf which reasoning: —', 'Not recorded', '$6']);
  assert.equal((await text(browser)).includes('200 additional tokens have no model details.'), false);
  await browser.click(help('About Models and costs'));
  await until(() => browser.evaluate(`document.body.innerText.includes('200 additional tokens have no model details.') && document.body.innerText.includes('$2')`), 'allocation explanation on demand');
  await wait(250);
  await browser.screenshot(path.join(output, 'browser-unassigned.png'));
  await browser.key('Escape');
  await browserWindow.loadURL(`${origin}/sessions?sessionSource=codex&sessionId=fixture-unclassified&sessionFocus=unclassified`);
  await until(async () => (await text(browser)).includes(unclassified.sessionTitle), 'unclassified fixture');
  assert.ok((await text(browser)).includes('19m · Includes estimates'));
  assert.equal(await browser.evaluate(`${dialog}.querySelectorAll('table tbody tr').length`), 1);
  assert.deepEqual(await browser.evaluate(`[...${dialog}.querySelector('table tbody tr').cells].map(cell=>cell.innerText)`), ['gpt-fixture-model-with-a-long-name', '1K', '10', '880', '0', '10\nOf which reasoning: 3', '0', '$0']);
  await browser.click(help('About Models and costs'));
  await until(() => browser.evaluate(`document.body.innerText.includes('Unclassified tokens: 100')`), 'unclassified explanation on demand');
  await browser.key('Escape');
  checks.push('summary-retains-unknown-parts-unallocated-cost-unclassified-tokens-and-zero');
  resumeBlocked = true;
  await browserWindow.loadURL(`${origin}/sessions?sessionSource=codex&sessionId=fixture-root&sessionFocus=blocked`);
  await until(async () => (await text(browser)).includes('no compatible resume entry'), 'source-specific unavailable reason');
  assert.equal(await browser.evaluate(`(${button('Copy resume command')}).disabled`), true, 'explicit null must not use an old bulk command');
  assert.equal(await browser.evaluate(`(${button('Continue session')}).disabled && !(${button('Open folder')}).disabled`), true);
  actionsUnavailable = true;
  await browserWindow.loadURL(`${origin}/sessions?sessionSource=codex&sessionId=fixture-root&sessionFocus=legacy`);
  await until(async () => (await text(browser)).includes('Could not open.'), 'legacy actions unavailable');
  assert.equal(await browser.evaluate(`(${button('Continue session')}).disabled && (${button('Open folder')}).disabled`), true);
  await browser.click(button('Copy resume command'));
  await until(() => clipboard.readText() === 'codex resume fixture-root', 'legacy command fallback');
  await browser.click(button('Copy project path'));
  await until(() => clipboard.readText() === fixtureClipboardDirectory, 'legacy directory fallback');
  checks.push('runtime-null-command-and-legacy-command-directory-copy-fallback');
  await browser.click(button('With related sessions'));
  await until(async () => (await text(browser)).includes('≥ $9.9'), 'browser pricing uses related scope');
  const browserOriginalUrl = browserWindow.webContents.getURL();
  await browser.evaluate(`[...${dialog}.querySelectorAll('a')].find(el=>el.textContent==='View model reference prices').scrollIntoView({block:'center'}); true`);
  const browserScroll = await browser.evaluate(`${dialog}.querySelector('.modal__body').scrollTop`);
  const browserReferenceCreated = new Promise(resolve => browserWindow.webContents.once('did-create-window', resolve));
  await browser.click(`[...${dialog}.querySelectorAll('a')].find(el=>el.textContent==='View model reference prices')`);
  const browserReference = await browserReferenceCreated; windows.push(browserReference);
  browserReference.setSize(...browserWindow.getSize());
  const priceBrowser = await connect(browserReference);
  await until(() => priceBrowser.evaluate(`document.body.innerText.includes('Session models (2)') && document.body.innerText.includes('unpriced-fixture-model') && document.body.innerText.includes('gpt-fixture-model-with-a-long-name')`), 'browser multi-model pricing filter in new tab');
  assert.equal(browserWindow.webContents.getURL(), browserOriginalUrl);
  assert.equal(await browser.evaluate(`Boolean(${dialog})`), true);
  assert.equal(await browser.evaluate(`${dialog}.querySelector('.modal__body').scrollTop`), browserScroll);
  assert.equal(await priceBrowser.evaluate('typeof window.tud'), 'undefined');
  assert.equal(await priceBrowser.evaluate(`window.opener === null`), true);
  assert.equal(await priceBrowser.evaluate(`document.body.innerText.includes('unrelated-model')`), false);
  await pricingHeadingsVisible(priceBrowser);
  await priceBrowser.screenshot(path.join(output, 'browser-pricing.png'));
  await priceBrowser.click(`[...document.querySelectorAll('button')].find(el=>el.getAttribute('aria-label')==='Remove Session models filter')`);
  await until(() => priceBrowser.evaluate(`document.body.innerText.includes('unrelated-model') && !location.search.includes('models=')`), 'clear session model filter');
  const unmatchedQuery = new URLSearchParams({ models: JSON.stringify([{ source: 'codex', model: 'missing-fixture-model' }]) });
  await browserReference.loadURL(`${origin}/pricing?${unmatchedQuery}`);
  await until(() => priceBrowser.evaluate(`document.body.innerText.includes('Unmatched models: 1')`), 'unmatched model status');
  assert.equal(await priceBrowser.evaluate(`document.body.innerText.includes('unrelated-model') || document.body.innerText.includes('gpt-fixture-model-with-a-long-name')`), false);
  await priceBrowser.screenshot(path.join(output, 'browser-pricing-unmatched.png'));
  checks.push('browser-new-tab-preserves-session-scroll-and-price-filter-clear-unmatched');
  assert.equal(client.errors.length, 0, JSON.stringify(client.errors));
  assert.equal(browser.errors.length, 0, JSON.stringify(browser.errors));
  await writeFile(path.join(output, 'result.json'), JSON.stringify({ ok: true, checks }, null, 2));
  console.log(JSON.stringify({ ok: true, checks, output }));
}
const deadline = setTimeout(() => app.exit(2), 120_000);
void app.whenReady().then(main).catch(async error => { console.error(error); await mkdir(output, { recursive: true }); await writeFile(path.join(output, 'failure.txt'), String(error.stack ?? error)); await writeFile(path.join(output, 'diagnostics.json'), JSON.stringify({ activityCalls, windows: windows.map(window => window.isDestroyed() ? null : window.webContents.getURL()), errors: clients.map(client => client.errors) }, null, 2)); for (let i = 0; i < clients.length; i++) { if (windows[i]?.isDestroyed()) continue; try { await clients[i].screenshot(path.join(output, `failure-${i}.png`)); await writeFile(path.join(output, `failure-${i}.txt`), await clients[i].evaluate('document.body.innerText')); } catch {} } process.exitCode = 1; }).finally(async () => { for (const client of clients) client.close(); for (const window of windows) if (!window.isDestroyed()) window.destroy(); if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); clearTimeout(deadline); app.exit(process.exitCode ?? 0); });
