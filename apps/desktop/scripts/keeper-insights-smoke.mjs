// Built Dashboard and Desktop renderer + real Core API with synthetic data and host preferences.
// This creates its own window and profile. It never attaches to a running app.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixtureApp as app, FixtureWindow as BrowserWindow, fixtureIpc as ipcMain } from './renderer-fixture.mjs';
import { connectPage, unusedPort, wait } from './desktop-cdp.mjs';

let createLocalApiApp, BucketStore, applyRemotePricingOverlay, createAggregateCache, verifyDataBackup, DEFAULT_QUOTA_PREFERENCES;

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspace = path.resolve(desktop, '../..');
const output = path.resolve(process.argv[2] ?? path.join(workspace, `.quotern-dev/keeper-insights-ui-${Date.now()}-${process.pid}`));
assert.ok(!existsSync(output), 'Use a fresh dedicated output directory');
app.setPath('userData', path.join(output, 'profile'));
app.commandLine.appendSwitch('lang', 'en-US');
app.on('window-all-closed', () => {});
await mkdir(path.join(output, 'profile'), { recursive: true });
const port = await unusedPort();
app.commandLine.appendSwitch('remote-debugging-port', String(port));
const checks = [], calls = [];
let window, client, downloaded, locale = 'zh-CN';
const until = async (predicate, label) => {
  for (let i = 0; i < 150; i++) { if (await predicate()) return; await wait(100); }
  throw Error(`Timed out: ${label}`);
};
const body = () => client.evaluate('document.body.innerText');
const button = text => `[...document.querySelectorAll('button')].find(el=>el.textContent.trim()===${JSON.stringify(text)})`;
const labelInput = label => `document.getElementById([...document.querySelectorAll('label')].find(el=>el.textContent.trim()===${JSON.stringify(label)})?.htmlFor)`;
const select = label => `[...document.querySelectorAll('button[aria-haspopup="listbox"]')].find(el=>el.getAttribute('aria-label')===${JSON.stringify(label)} || el.parentElement?.textContent.includes(${JSON.stringify(label)}))`;
const option = label => `[...document.querySelectorAll('[role="option"]')].find(el=>el.textContent.trim()===${JSON.stringify(label)})`;
const dialog = 'document.querySelectorAll("[role=dialog]")';
const route = async hash => { await window.loadFile(path.join(desktop, 'out/renderer/index.html'), { hash }); };
const snapshot = async name => { await client.screenshot(path.join(output, `${name}.png`)); };
const fits = async () => {
  const layout = await client.evaluate('({ width:innerWidth, scroll:document.documentElement.scrollWidth })');
  assert.ok(layout.scroll <= layout.width + 1, 'page must fit the viewport '+JSON.stringify(layout));
};

async function seed() {
  const dataDir = path.join(output, 'data'), quotaDir = path.join(output, 'profile/quota');
  for (const dir of ['queue', 'sessions', 'achievements']) await mkdir(path.join(dataDir, dir), { recursive: true });
  await mkdir(quotaDir, { recursive: true });
  const now = Math.floor(Date.now() / 1000), iso = at => new Date(at * 1000).toISOString();
  // Cover the calendar and its comparison window so the fixture never starts a local backfill.
  const since = iso(now - 365 * 86400);
  const config = { deviceId: 'synthetic-keeper', hostname: 'Synthetic acceptance', statsSince: since, localCollectSince: since, lastSyncAt: iso(now) };
  await writeFile(path.join(dataDir, 'config.json'), JSON.stringify(config));
  await writeFile(path.join(dataDir, 'cursors.json'), '{}');
  await writeFile(path.join(dataDir, 'achievements/state.json'), JSON.stringify({ version: 1, initializedAt: iso(now), earned: [], records: [], annual: [], preferences: { celebrationsEnabled: false, showcaseIds: [] } }));
  applyRemotePricingOverlay({ exact: { 'openai/gpt-6.1-sol': { input: 2, output: 4, cache_read: 1, cache_write: 2 }, 'anthropic/claude-opus-4-8': { input: 3, output: 8, cache_read: 1, cache_write: 3 } } });
  const rows = [];
  for (const [source, model, project] of [['codex', 'openai/gpt-6.1-sol', '合成验收 Alpha'], ['claude', 'anthropic/claude-opus-4-8', '合成验收 Beta']]) {
    const files = {};
    for (let day = 0; day < 7; day++) {
      const sessionId = `synthetic-${source}-${day}`, timestamp = iso(now - day * 86400 - 1200);
      // The most active project sorts after Alpha alphabetically and has samples from both agents.
      const projectLabel = day === 6 ? '合成验收 Beta' : project;
      const base = { source, sessionId, timestamp, projectLabel };
      const tokenParts = { input_tokens: 10000, output_tokens: 2000, cached_input_tokens: 3000, cache_creation_input_tokens: 0, reasoning_output_tokens: 0 };
      const evidence = Object.fromEntries(Array.from({ length: 6 }, (_, n) => [`request-${n}`, { ...base, id: `request-${n}`, kind: 'request', model, timestamp: iso(now - day * 86400 - 1200 + n * 20), ttftMs: day === (source === 'codex' ? 0 : 1) ? 300 + day * 150 + n * 130 : undefined, outputTokens: 400 + n * 80, durationMs: 2000 + n * 300 + day * 200 }]));
      files[`${sessionId}.jsonl`] = { complete: true, size: 0, mtimeMs: 0, ino: 0, offset: 0, guard: '', context: { sessionId }, evidence,
        messages: { user: { ...base, id: 'user', role: 'user' }, assistant: { ...base, id: 'assistant', role: 'assistant' } },
        observations: { usage: { ...base, id: 'usage', model, tokens: 15000, usageKnown: true, tokenParts, costUsd: null, costKind: 'estimated', costBasis: 'request-facts', billing: { service: source === 'codex' ? 'openai' : 'anthropic', mode: 'subscription', accountRef: source === 'codex' ? 'a'.repeat(64) : null, evidence: 'recorded' } } },
        titles: { [sessionId]: { title: `${projectLabel} ${day + 1}`, priority: 2 } } };
      rows.push({ source, model, project: projectLabel, hour_start: iso(Math.floor((now - day * 86400 - 1200) / 1800) * 1800), ...tokenParts, total_tokens: 15000, conversation_count: 1 });
    }
    await writeFile(path.join(dataDir, `sessions/${source}.json`), JSON.stringify({ version: 11, source, complete: true, files }));
  }
  for (const month of new Set(rows.map(row => row.hour_start.slice(0, 7)))) await writeFile(path.join(dataDir, `queue/${month}.jsonl`), rows.filter(row => row.hour_start.startsWith(month)).map(row => JSON.stringify(row)).join('\n') + '\n');
  const samples = [-1, 0].flatMap(cycle => Array.from({ length: 8 }, (_, n) => ({ at: now - 1800 + cycle * 18000 + n * 200, usedPercent: 10 + n * 7, resetsAt: now + 16200 + cycle * 18000, durationSeconds: 18000, service: 'openai', accountRef: 'a'.repeat(64) })));
  await writeFile(path.join(quotaDir, 'history.json'), JSON.stringify({ 'codex:synthetic-private:account:18000': samples }));
  await writeFile(path.join(quotaDir, 'preferences.json'), JSON.stringify(DEFAULT_QUOTA_PREFERENCES));
  const provider = { id: 'codex', provenance: { source: 'native', identityVerified: true, accountRef: 'a'.repeat(64), observer: 'fixture', observedAt: now }, label: 'Codex', status: 'ready', planLabel: 'Pro', fetchedAt: now, queriedAt: now, stale: false, message: null, details: [], resetCredits: null, refreshing: false, nextRefreshAt: null, analyses: {}, service: null, windows: [{ id: 'account:18000', label: '5h', usedPercent: 59, resetsAt: now + 16200, durationSeconds: 18000 }] };
  const quota = { providers: [provider], preferences: DEFAULT_QUOTA_PREFERENCES, notice: null };
  const store = new BucketStore(); store.apply(rows);
  const aggregateCache = await createAggregateCache(dataDir, rows);
  let failNextPriceUpdate = false;
  const rebuild = aggregateCache.rebuildFromRows.bind(aggregateCache);
  aggregateCache.rebuildFromRows = async rows => { await wait(500); if (failNextPriceUpdate) { failNextPriceUpdate = false; throw new Error('Synthetic cache write failure'); } await rebuild(rows); };
  const api = createLocalApiApp({ dataDir, bucketStore: store, aggregateCache, getConfig: () => config, sessionActionsIpc: true, desktopQuotaDirectory: quotaDir, getQuotaState: () => quota });
  return { dataDir, api, quota, failPriceUpdate: () => { failNextPriceUpdate = true; } };
}

async function checkSelectedCount(page, label) {
  const selected = page.locator('[role="option"][aria-selected="true"]').filter({ hasText: label });
  const count = selected.locator('[data-filter-count]');
  await count.waitFor();
  const [number, indicator] = await Promise.all([
    count.boundingBox(), selected.locator('[data-slot="list-box-item-indicator"]').boundingBox(),
  ]);
  assert.ok(number && indicator && number.x + number.width <= indicator.x, label + ' count clears the checkmark');
}

async function checkSharedFilters(page, mode, open) {
  await open('/dashboard');
  const bar = page.getByRole('group', { name: '筛选条件', exact: true });
  const quick = key => bar.locator(`[data-range-key="${key}"]`);
  const action = name => page.getByRole('button', { name, exact: true });
  const agent = bar.locator('.select__trigger').first();
  const remove = source => bar.getByRole('button', { name: '移除筛选：Agent: ' + source });
  const go = async name => {
    await page.locator('nav').getByRole('link', { name, exact: true }).click();
    await page.locator('nav a[aria-current="page"]').filter({ hasText: name }).waitFor();
  };
  const chosen = key => quick(key).getAttribute('aria-pressed').then(value => value === 'true');
  const pages = ['用量总览', '会话', '开发任务', '性能分析'];
  const choices = ['last-30-days', 'today', 'last-7-days', 'last-90-days'];
  await quick(choices[0]).click();
  for (const [index, name] of pages.entries()) {
    if (index) {
      await go(name);
      await remove('Codex').waitFor();
      assert.ok(await chosen(choices[0]), name + ' inherits overview range');
    }
    const failOptions = mode === 'web' && name === '开发任务';
    if (failOptions) {
      await page.route('**/functions/tud-session-list?*', route => route.fulfill({
        status: 500, json: { success: false, message: 'OPTIONS_UNAVAILABLE' },
      }), { times: 1 });
    }
    await agent.click();
    if (failOptions) {
      const failure = page.getByText('Agent 列表加载失败');
      await failure.waitFor();
      await action('重试').click();
      await failure.waitFor({ state: 'detached' });
    }
    if (!index) await page.getByRole('option', { name: /Codex/ }).click();
    await page.getByRole('option', { name: /Claude/ }).click();
    if (name === '会话') await checkSelectedCount(page, 'Codex');
    await page.keyboard.press('Escape');
    await until(async () => (await agent.innerText()).includes('已选 2 个 Agent'), mode + ' multi-select ' + name);
    await remove('Claude').click();
    await until(() => agent.evaluate(el => el === document.activeElement && el.innerText.includes('Codex')), name + ' remove restores focus');
    const days = page.getByRole('grid').locator('[data-slot="range-calendar-cell"]:not([data-disabled])');
    await quick('custom').click();
    await action('上个月').click();
    await days.nth(0).click();
    await days.nth(2).click();
    await action('取消').filter({ hasText: '取消' }).click();
    await action('确定').waitFor({ state: 'detached' });
    assert.ok(await chosen(choices[0]), name + ' cancelling the calendar keeps the preset');
    await quick('custom').click();
    await action('上个月').click();
    await days.nth(0).click();
    await days.nth(2).click();
    assert.ok(await chosen(choices[0]), 'calendar is a draft until confirmation');
    await action('确定').click();
    await until(() => chosen('custom'), mode + ' custom ' + name);
    await action('清除日期范围').click();
    await until(() => quick(choices[0]).evaluate(el => el.getAttribute('aria-pressed') === 'true'
      && el === document.activeElement), mode + ' restores 30D and focus on ' + name);
    await remove('Codex').waitFor();
    await page.screenshot({ animations: 'disabled', path: path.join(output, mode + '-shared-' + index + '.png') });
    if (index) {
      await action('清除筛选').click();
      await remove('Codex').waitFor({ state: 'detached' });
      if (name === '会话') {
        const input = bar.locator('input[name=q]');
        await input.fill('no-such-session');
        await action('搜索会话').click();
        await page.locator('[data-session-count]').filter({ hasText: /^0 / }).waitFor();
        assert.ok(await agent.isVisible() && await agent.isDisabled(), 'keep the empty agent control in place');
        await action('清除筛选').click();
        await until(async () => await input.inputValue() === '' && await agent.isEnabled(), mode + ' recovers from no matches');
      }
      await quick(choices[index]).click();
    }
  }
  for (const [index, name] of pages.entries()) {
    await go(name);
    await until(() => chosen(choices[index]), name + ' restores its own range');
    assert.equal(await remove('Codex').count(), index ? 0 : 1);
  }
  // The overview card links to its own scope even if the session tab has already been visited.
  await go(pages[0]);
  await quick('custom').click();
  await action('上个月').click();
  await page.getByRole('grid').locator('[data-slot="range-calendar-cell"]:not([data-disabled])').first().click();
  await action('结束日期设为今天').click();
  await action('确定').click();
  await until(() => chosen('custom'), mode + ' custom range on overview');
  await page.getByRole('link', { name: /^查看全部 \d+ 个会话$/ }).click();
  await page.locator('nav a[aria-current="page"]').filter({ hasText: pages[1] }).waitFor();
  await remove('Codex').waitFor();
  assert.ok(await chosen('custom'), 'session preview link passes custom dates');
  await action('清除日期范围').click();
  await until(() => chosen(choices[0]), mode + ' session preview link preserves previous shortcut');
  checks.push(mode + '-four-page-filters-multi-select-calendar-chip-focus-and-navigation');
}

async function checkInsightFilters(page, mode, open, requests) {
  page.setDefaultTimeout(6000);
  const bar = page.getByRole('group', { name: '筛选条件', exact: true });
  const preset = key => bar.locator(`[data-range-key="${key}"]`);
  for (const section of ['tasks', 'performance']) {
    await open('/' + section);
    const queries = () => requests.filter(call => call.route.startsWith('/functions/tud-' + section + '?'));
    const last = () => new URL(queries().at(-1)?.route ?? '/', 'http://local').searchParams;
    await page.getByRole('heading', { name: section === 'tasks' ? '开发任务' : '性能分析', level: 1 }).waitFor();
    await until(() => last().get('days') === '7', mode + ' initial ' + section);
    assert.equal(await preset('last-7-days').getAttribute('aria-pressed'), 'true');
    await preset('last-24-hours').click();
    await until(() => Date.parse(last().get('toTime')) - Date.parse(last().get('fromTime')) === 86400000, mode + ' rolling ' + section);
    await preset('today').click();
    await until(() => last().get('days') === '1' && !last().has('fromTime'), mode + ' today ' + section);
    assert.equal(queries().filter(call => call.route.includes('fromTime=')).length, 1, mode + ' uses one fresh 1D window');
    await preset('last-30-days').click();
    await until(() => last().get('days') === '30', mode + ' monthly ' + section);
    await preset('custom').click();
    await page.getByRole('button', { name: '确定', exact: true }).click();
    await until(() => last().has('fromDate') && last().has('toDate') && !last().has('fromTime'), mode + ' calendar ' + section);
    await bar.getByRole('button', { name: '清除日期范围' }).click();
    await until(() => last().get('days') === '30' && !last().has('fromDate'), mode + ' clear calendar ' + section);
    await bar.locator('.autocomplete__trigger button').click();
    const projects = page.getByPlaceholder('搜索项目');
    const options = page.getByRole('listbox').getByRole('option');
    const projectRows = () => options.evaluateAll(items => items.map(item => item.textContent.trim()));
    const isTask = section === 'tasks';
    const counts = isTask ? ['共 8 项任务', '共 6 项任务'] : ['共 48 个样本', '共 36 个样本'];
    await until(async () => (await projectRows()).length === 3, mode + ' project choices ' + section);
    assert.deepEqual(await projectRows(), ['全部项目', '合成验收 Beta' + counts[0], '合成验收 Alpha' + counts[1]]);
    await page.screenshot({ animations: 'disabled', path: path.join(output, mode + '-' + section + '-projects.png') });
    await projects.fill('no-such-project');
    await page.getByText('没有匹配的项目', { exact: true }).waitFor();
    await projects.fill('Alpha');
    await page.getByRole('option', { name: '合成验收 Alpha' }).click();
    await until(() => last().get('project') === '合成验收 Alpha', mode + ' project ' + section);
    if (section === 'tasks') {
      const input = bar.locator('input[name=q]');
      await input.fill('Alpha 1');
      await until(() => last().get('q') === 'Alpha 1' && last().has('project'), mode + ' live search');
      await page.locator('article').filter({ hasText: 'Alpha 1' }).waitFor();
      assert.equal(await page.locator('article').count(), 1);
      await bar.locator('.select__trigger').filter({ hasText: '最近活动' }).click();
      await page.getByRole('option', { name: '用量费用' }).click();
      await until(() => last().get('sort') === 'cost' && last().get('q') === 'Alpha 1', mode + ' sort after search');
    } else {
      await bar.getByText('全部模型', { exact: true }).filter({ visible: true }).click();
      await page.getByRole('option', { name: 'openai/gpt-6.1-sol' }).click();
      await until(() => last().get('model') === 'openai/gpt-6.1-sol' && last().has('project'), mode + ' model');
    }
    await page.locator('[role=listbox]').waitFor({ state: 'detached' });
    await page.setViewportSize({ width: 320, height: 760 });
    await page.evaluate(() => (document.querySelector('[data-dashboard-scroll-container]') ?? window).scrollTo({ top: 0, behavior: 'instant' }));
    await until(() => bar.evaluate(el => el.scrollWidth <= el.clientWidth + 1
      && document.documentElement.scrollWidth <= innerWidth + 1 && el.getBoundingClientRect().top >= 0), mode + ' 320px ' + section);
    await page.screenshot({ animations: 'disabled', path: path.join(output, mode + '-' + section + '-filters-320.png') });
    await bar.locator('.autocomplete__trigger button').click();
    const filteredCounts = isTask ? ['共 1 项任务', '共 0 项任务'] : ['共 36 个样本', '共 6 个样本'];
    await until(async () => (await projectRows())[1] === '合成验收 Alpha' + filteredCounts[0], mode + ' updated counts ' + section);
    assert.deepEqual(await projectRows(), ['全部项目', '合成验收 Alpha' + filteredCounts[0], '合成验收 Beta' + filteredCounts[1]]);
    await checkSelectedCount(page, '合成验收 Alpha');
    assert.ok(await options.evaluateAll(items => items.every(item => item.getBoundingClientRect().right <= innerWidth && item.scrollWidth <= item.clientWidth + 1)));
    await page.screenshot({ animations: 'disabled', path: path.join(output, mode + '-' + section + '-projects-320.png') });
    await page.getByRole('button', { name: '清除项目筛选', exact: true }).click();
    await until(async () => !last().has('project') && await projects.evaluate(el => document.activeElement === el), mode + ' clear project and keep search focus');
    await page.getByRole('option', { name: '合成验收 Alpha' }).click();
    await until(() => last().has('project') && last().has(isTask ? 'q' : 'model'), mode + ' reselect project');
    await bar.getByRole('button', { name: isTask ? /^移除筛选：项目:/ : /^移除筛选：模型:/ }).click();
    const trigger = isTask ? bar.locator('.autocomplete__trigger button') : bar.locator('.select__trigger').last();
    await until(() => !last().has(isTask ? 'project' : 'model') && last().has(isTask ? 'q' : 'project')
      && trigger.evaluate(el => el === document.activeElement), mode + ' remove one filter ' + section);
    await bar.getByRole('button', { name: '清除筛选' }).click();
    await until(() => !last().has('q') && !last().has('model') && !last().has('project') && last().get('days') === '30', mode + ' clear filters ' + section);
    if (isTask) assert.equal(last().get('sort'), 'cost', 'clearing filters retains task sorting');
    await page.setViewportSize({ width: 1100, height: 920 });
  }
  checks.push(mode + '-insights-presets-calendar-project-search-sort-model-clear', mode + '-shared-project-counts-order-and-focus');
}

async function main() {
  const { dataDir, api, quota, failPriceUpdate } = await seed();
  let missingPriceJob = false;
  let failComparison = false;
  let restoreResponseGate;
  ipcMain.handle('tud:api-request', async (_event, route, init) => {
    if (failComparison && route.startsWith('/functions/tud-performance?') && route.includes('compareModels=')) {
      return { status: 500, body: { success: false, message: 'COMPARISON_FAILURE' } };
    }
    const response = await api.request(`http://tud.local${route}`, init);
    const result = await response.json();
    if (restoreResponseGate && route === '/functions/tud-local-admin/backup' && init?.method === 'POST') await restoreResponseGate;
    if (missingPriceJob && route.startsWith('/functions/tud-local-admin/pricing/recalculation?id=')) { missingPriceJob = false; result.data.job = null; }
    calls.push({ route, method: init?.method ?? 'GET', status: response.status, success: result.success, message: result.message });
    return { status: response.status, body: result };
  });
  const localeState = () => ({ preference: locale, resolved: locale === 'system' ? 'en' : locale, systemLocale: 'en' });
  ipcMain.handle('locale:get', localeState);
  ipcMain.handle('locale:set', (_event, value) => { locale = value; const state = localeState(); window.webContents.send('locale:changed', state); return state; });
  ipcMain.handle('theme:get', () => ({ mode: 'light', resolved: 'light' }));
  ipcMain.on('theme:set', (_event, mode) => window.webContents.send('theme:changed', { mode, resolved: mode === 'dark' ? 'dark' : 'light' }));
  ipcMain.handle('auto-update:get-state', () => ({ status: 'unsupported', currentVersion: 'fixture' }));
  ipcMain.handle('dashboard-range:get', () => 'last-7-days');
  ipcMain.handle('dashboard-range:set', (_event, value) => value);
  ipcMain.handle('dsh-pet:navigation-get', () => null);
  ipcMain.handle('quota:navigation:get', () => null);
  for (const channel of ['autostart:get', 'autostart:get-hidden', 'tray-usage:get']) ipcMain.handle(channel, () => false);
  ipcMain.handle('tray-usage-mode:get', () => 'both');
  ipcMain.handle('quota:get', () => quota);
  ipcMain.handle('quota:refresh', () => quota);
  window = new BrowserWindow({ width: 1100, height: 920, show: true, desktop: true, webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  window.webContents.session.on('will-download', (_event, item) => { const file = path.join(output, 'downloaded-backup.json'); item.setSavePath(file); item.once('done', (_event, state) => { if (state === 'completed') downloaded = file; }); });
  const { createHttpServer, listenServer } = await import('../../../packages/core/dist/index.js');
  const server = createHttpServer({ honoApp: api, staticDir: path.join(workspace, 'packages/dashboard/dist'), port: 0 });
  const { port: webPort } = await listenServer(server, '127.0.0.1', 0);
  const web = new BrowserWindow({ width: 1100, height: 920 });
  const webCalls = [];
  server.on('request', request => webCalls.push({ route: request.url }));
  try {
    await web.loadURL('about:blank');
    await web.page.addInitScript(() => localStorage.setItem('quotern.locale.preference', 'zh-CN'));
    const openWeb = path => web.loadURL('http://127.0.0.1:' + webPort + path);
    await checkInsightFilters(web.page, 'web', openWeb, webCalls);
    await checkSharedFilters(web.page, 'web', openWeb);
  } finally {
    web.destroy();
    server.close();
  }
  await window.loadURL('about:blank');
  await checkInsightFilters(window.page, 'desktop', route, calls);
  // Hash navigation keeps the previous visits in memory. Start a new shell for first-visit assertions.
  await window.loadURL('about:blank');
  await checkSharedFilters(window.page, 'desktop', route);
  await window.loadURL('about:blank');
  await route('/performance');
  let target;
  await until(async () => { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(page => page.type === 'page' && page.url === window.webContents.getURL()); return target; }, 'renderer debugger');
  client = await connectPage(target, { waitForActionability: true });
  await until(async () => (await body()).includes('84 个样本'), '84 raw samples');
  await fits(); await snapshot('desktop-performance');
  await client.click(select('Agent')); await client.click(option('Codex')); await client.key('Escape');
  await until(async () => (await body()).includes('42 个样本'), 'source filters raw samples');
  await client.click(button('清除筛选')); await until(async () => (await body()).includes('84 个样本'), 'clear filters');
  await client.click(`[...document.querySelectorAll('[role="columnheader"]')].find(el=>el.textContent.includes('首字时间 P95'))`);
  await until(() => client.evaluate(`Boolean(document.querySelector('[aria-sort="ascending"]'))`), 'metric sorting');
  failComparison = true;
  await client.click(`document.querySelector('input[aria-label="比较 openai/gpt-6.1-sol"]').closest('label')`);
  await until(async () => (await body()).includes('以下保留上次读数。') && (await body()).includes('读取失败'), 'previous performance scope remains identifiable');
  assert.equal(await client.evaluate("document.querySelectorAll('[data-performance-samples] a').length"), 0);
  await client.click(button('清除比较'));
  await until(async () => !(await body()).includes('读取失败') && (await body()).includes('84 个样本'), 'failed comparison can be cleared');
  failComparison = false;
  for (const model of ['openai/gpt-6.1-sol', 'anthropic/claude-opus-4-8']) await client.click(`document.querySelector('input[aria-label="比较 ${model}"]').closest('label')`);
  await until(async () => (await body()).includes('已选 2 个模型') && (await body()).includes('模型首字时间 P50'), 'two model trends');
  await until(() => client.evaluate(`[...document.querySelectorAll('h2')].find(el=>el.textContent.includes('模型首字时间 P50'))?.closest('section').querySelectorAll('.recharts-line-dot').length === 2`), 'isolated model samples on different dates remain visible');
  await client.evaluate(`[...document.querySelectorAll('h2')].find(el=>el.textContent.includes('模型首字时间 P50')).scrollIntoView({block:'start'}); true`);
  await snapshot('desktop-performance-comparison');
  await client.click(`document.querySelector('button[aria-label="查看 openai/gpt-6.1-sol 的样本"]')`);
  await until(() => client.evaluate(`document.querySelectorAll('[data-performance-samples] tbody tr').length === 42 && [...document.querySelectorAll('[data-performance-samples] tbody tr')].every(row => row.textContent.includes('openai/gpt-6.1-sol'))`), 'model row filters samples');
  assert.equal(await client.evaluate(`[...document.querySelectorAll('h2')].find(el=>el.textContent.includes('模型首字时间 P50'))?.closest('section').querySelectorAll('.recharts-line-dot').length`), 2, 'inspecting samples retains both comparison trends');
  await client.evaluate(`document.querySelector('a[href*=sessionId]').scrollIntoView({block:'center'}); true`);
  const returnHash = await client.evaluate('location.hash');
  const returnTop = await client.evaluate('document.querySelector("[data-dashboard-scroll-container]")?.scrollTop ?? window.scrollY');
  await client.click("document.querySelector('a[href*=sessionId]')");
  await until(() => client.evaluate(`${dialog}.length > 0 && document.body.innerText.includes('本会话活动')`), 'sample opens exact session');
  await client.key('Escape');
  assert.ok((await body()).includes('性能样本关联会话'));
  await client.click(`[...document.querySelectorAll('a')].find(el=>el.textContent.includes('返回性能分析'))`);
  await until(() => client.evaluate(`location.hash === ${JSON.stringify(returnHash)} && Math.abs((document.querySelector('[data-dashboard-scroll-container]')?.scrollTop ?? window.scrollY) - ${returnTop}) < 3`), 'performance return restores URL and scroll');
  checks.push('desktop-real-ipc-performance-sort-compare-drilldown-and-return');

  await route('/tasks');
  const page = window.page;
  page.setDefaultTimeout(8000);
  const action = name => page.getByRole('button', { name, exact: true });
  await page.locator('article').first().waitFor();
  const selectTask = index => page.locator('article').nth(index).locator('label').first().click();
  await selectTask(0); await selectTask(1);
  await page.getByText('任务对比', { exact: true }).waitFor();
  await action('归为一个任务').click();
  await page.getByLabel('任务名', { exact: true }).fill('合成验收任务');
  await page.getByLabel('返工次数', { exact: true }).fill('2');
  await action('保存').click();
  const merged = page.locator('article').filter({ hasText: '合成验收任务' });
  await merged.locator('button[aria-expanded]').click();
  await merged.getByText('会话时间线', { exact: true }).waitFor();
  await fits(); await snapshot('desktop-task-timeline');
  await window.setSize(390, 780);
  const taskLink = merged.getByRole('link').first();
  await taskLink.evaluate(el => el.scrollIntoView({ block: 'center' }));
  const taskPosition = await page.evaluate(() => ({ hash: location.hash, top: window.scrollY }));
  assert.ok(taskPosition.top > 0, 'task timeline scrolled before entering a session');
  await taskLink.click();
  await page.getByRole('dialog').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('link', { name: '返回开发任务' }).click();
  await merged.getByText('会话时间线', { exact: true }).waitFor();
  await until(() => page.evaluate(({ hash, top }) => location.hash === hash && Math.abs(window.scrollY - top) < 3, taskPosition), 'task return restores URL and scroll');
  await fits(); await snapshot('desktop-tasks-narrow');
  await page.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('link', { name: '额度规划', exact: true }).click();
  await action('填写月费').click();
  await page.getByRole('spinbutton').fill('25.50');
  await action('保存').click();
  await page.getByText('已保存到本机', { exact: true }).waitFor();
  await page.getByText(/已归属用量/).waitFor();
  await page.getByText(/这段时间的模型估价/).waitFor();
  await fits(); await snapshot('desktop-subscriptions-narrow');
  const usageLink = page.getByRole('link', { name: /已归属用量/ });
  await usageLink.evaluate(el => el.scrollIntoView({ block: 'center' }));
  const quotaPosition = await page.evaluate(() => window.scrollY);
  await usageLink.click();
  await page.getByRole('link', { name: '返回额度规划' }).click();
  await page.getByText(/月费 \$25.5/).waitFor();
  await until(() => page.evaluate(top => Math.abs(window.scrollY - top) < 3, quotaPosition), 'quota return restores scroll');
  await window.setSize(1100, 920);
  const notes = JSON.parse(await readFile(path.join(dataDir, 'analysis-notes.json'), 'utf8'));
  assert.equal(notes.tasks[0].rework, 2);
  assert.equal(notes.tasks[0].members.length, 2);
  assert.equal(notes.monthlyUsd['codex:' + 'a'.repeat(64)], 25.5);
  checks.push('task-compare-group-session-return-and-account-monthly-fee');
  await route('/pricing');
  await until(() => client.evaluate(`Boolean(${button('用户价格')})`), 'price manager');
  assert.equal(await client.evaluate(`delete AbortSignal.any; typeof AbortSignal.any`), 'undefined');
  await client.click(button('用户价格'));
  await until(() => client.evaluate(`Boolean(${labelInput('完整模型 ID')})`), 'price form');
  await client.click(button('保存并更新估算'));
  await until(async () => (await body()).includes('请至少填写一项单价') && (await body()).includes('请填写有效的完整模型 ID'), 'empty form has field errors');
  assert.equal(await client.evaluate(`Boolean(${button('重试')})`), false, 'validation does not offer a network retry');
  await client.key('Escape');
  await client.fill('document.querySelector("input[type=search]")', 'gpt-6.1-sol');
  await until(() => client.evaluate(`(location.search + location.hash).includes('q=gpt-6.1-sol')`), 'pricing search survives reload');
  await until(() => client.evaluate(`Boolean(document.querySelector('button[aria-label="编辑 openai/gpt-6.1-sol 的用户价格"]'))`), 'model row edit');
  await client.click(`document.querySelector('button[aria-label="编辑 openai/gpt-6.1-sol 的用户价格"]')`);
  await until(() => client.evaluate(`${labelInput('完整模型 ID')}?.value === 'openai/gpt-6.1-sol'`), 'row prefills exact ID');
  await until(async () => (await body()).includes('当前生效') && (await body()).includes('修改后'), 'base rate preview');
  await client.fill(labelInput('输入'), '-1');
  await client.click(button('保存并更新估算'));
  await until(async () => (await body()).includes('0–1000000'), 'negative price rejected');
  await client.fill(labelInput('输入'), '0');
  failPriceUpdate();
  await client.click(button('保存并更新估算'));
  await until(async () => (await body()).includes('价格已保存 · 历史估算更新中'), 'save acknowledged before recalculation');
  await until(async () => (await body()).includes('历史估算更新未完成'), 'recalculation failure is actionable');
  const savedBeforeRetry = await readFile(path.join(dataDir, 'pricing-manual.json'), 'utf8');
  missingPriceJob = true;
  await client.click(button('重试更新估算'));
  await until(async () => (await body()).includes('暂时无法确认估算更新结果'), 'missing job has a recovery action');
  await client.click(button('重新读取并保留草稿'));
  await until(async () => (await body()).includes('已保存并更新估算'), 'price saved');
  assert.equal(await readFile(path.join(dataDir, 'pricing-manual.json'), 'utf8'), savedBeforeRetry, 'retry does not resubmit a draft');
  assert.equal(JSON.parse(await readFile(path.join(dataDir, 'pricing-manual.json'), 'utf8')).models['openai/gpt-6.1-sol'].input, 0);
  assert.equal(await client.evaluate('document.activeElement.textContent.trim()'), '保存并更新估算');
  await snapshot('desktop-manual-pricing');
  await client.click(button('恢复参考价'));
  await until(() => client.evaluate(`Boolean(${button('保存并更新估算')} && !${button('保存并更新估算')}.disabled && ${button('恢复参考价')}?.disabled)`), 'price override removed');
  assert.equal(JSON.parse(await readFile(path.join(dataDir, 'pricing-manual.json'), 'utf8')).models['openai/gpt-6.1-sol'], undefined);
  await client.key('Escape'); await until(() => client.evaluate(`${dialog}.length === 0`), 'Escape closes after save');
  checks.push('desktop-price-row-prefill-preview-validation-background-failure-retry-revert-and-focus');
  checks.push('desktop-price-progress-without-abort-signal-any');

  await route('/dashboard');
  await until(() => client.evaluate(`Boolean(document.querySelector('button[aria-label="查看 Codex 额度详情"]'))`), 'quota card');
  await client.click(`document.querySelector('button[aria-label="查看 Codex 额度详情"]').parentElement`);
  await until(() => client.evaluate(`${dialog}.length === 1`), 'quota details opened by click');
  assert.equal(await client.evaluate(`Boolean([...${dialog}].at(-1).querySelector('[role=tablist]'))`), false, 'quota details have no tabs');
  window.setSize(390, 780); await wait(150); await fits();
  assert.equal(await client.evaluate(`(()=>{const d=[...${dialog}].at(-1);return d.scrollWidth<=d.clientWidth+1})()`), true, 'quota details fit narrow screen');
  await snapshot('desktop-quota-details-narrow');
  await client.key('Escape');
  await until(() => client.evaluate(`${dialog}.length === 0`), 'one Escape closes quota details');
  await until(() => client.evaluate('document.activeElement.getAttribute("aria-label") === "查看 Codex 额度详情"'), 'quota detail restores trigger focus');
  checks.push('desktop-quota-details-click-narrow-escape-and-focus');

  window.setSize(1000, 920);
  // Use the production shell navigation event to select the data settings tab.
  await client.evaluate('window.dispatchEvent(new CustomEvent("tud:open-settings", { detail: { tab: "data" } })); true');
  await until(() => client.evaluate(`Boolean(${button('创建并下载备份')})`), 'backup settings');
  await client.click(button('创建并下载备份'));
  await until(() => downloaded, 'backup download completes');
  const backup = JSON.parse(await readFile(downloaded, 'utf8'));
  verifyDataBackup(backup);
  assert.ok(backup.files.some(file => file.path === 'desktop/quota/history.json'));
  assert.deepEqual(JSON.parse(backup.files.find(file => file.path === 'analysis-notes.json').content), notes);
  assert.ok(!JSON.parse(backup.files.find(file => file.path === 'config.json').content).deviceId);
  const { root } = await client.call('DOM.getDocument');
  const { nodeId } = await client.call('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type=file]' });
  await client.call('DOM.setFileInputFiles', { nodeId, files: [downloaded] });
  await until(async () => (await body()).includes('校验通过'), 'file input verifies saved backup');
  await until(() => client.evaluate('Boolean(document.querySelector("[data-backup-preview]"))'), 'validated content preview');
  assert.ok((await body()).includes('用量记录时间（UTC）'));
  assert.ok((await body()).includes('包含来源：Claude · Codex'));
  assert.ok((await body()).includes('新目录只包含该备份的内容'));
  await client.fill(labelInput('恢复目录（必须尚不存在）'), dataDir);
  await client.click(button('恢复到新目录'));
  await until(async () => (await body()).includes('目标已存在'), 'existing directory rejected');
  await until(async () => (await body()).includes('保护备份已保存'), 'protection remains visible after restore conflict');
  const protectionFiles = (await import('node:fs/promises')).readdir;
  const protections = await protectionFiles(path.join(dataDir, 'backups'));
  assert.equal(protections.length, 1);
  verifyDataBackup(JSON.parse(await readFile(path.join(dataDir, 'backups', protections[0]), 'utf8')));
  const restored = path.join(output, 'restored');
  await client.fill(labelInput('恢复目录（必须尚不存在）'), restored);
  let releaseResponse;
  restoreResponseGate = new Promise(resolve => { releaseResponse = resolve; });
  await client.click(button('恢复到新目录'));
  await client.key('Escape');
  await until(() => client.evaluate(`${dialog}.length === 0`), 'settings can close during restore');
  await client.evaluate('window.dispatchEvent(new CustomEvent("tud:open-settings", { detail: { tab: "data" } })); true');
  await until(() => client.evaluate(`Boolean((${button('创建并下载备份')})?.disabled)`), 'restore remains busy after reopening');
  releaseResponse();
  restoreResponseGate = undefined;
  await until(async () => (await body()).includes('恢复完成，目录'), 'restore completes');
  assert.equal(await readFile(path.join(restored, 'sessions/codex.json'), 'utf8'), await readFile(path.join(dataDir, 'sessions/codex.json'), 'utf8'));
  await snapshot('desktop-backup-restored');
  const broken = path.join(output, 'corrupt-backup.json'); await writeFile(broken, '{"invalid":true}');
  const dom = await client.call('DOM.getDocument');
  const input = await client.call('DOM.querySelector', { nodeId: dom.root.nodeId, selector: 'input[type=file]' });
  await client.call('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [broken] });
  await until(async () => (await body()).includes('备份校验失败'), 'corrupt backup rejected');
  assert.equal(await client.evaluate(`Boolean(${button('恢复到新目录')})`), false);
  checks.push('desktop-backup-content-preview-protection-conflict-path-and-real-restore');

  await client.evaluate('window.dispatchEvent(new CustomEvent("tud:open-settings", { detail: { tab: "appearance" } })); true');
  await client.click(`document.querySelector('input[name="token-unit-mode"][value="international"]').closest('label')`);
  await until(() => client.evaluate(`document.querySelector('input[name="token-unit-mode"][value="international"]').checked`), 'international token units selected');
  await client.key('Escape');
  await client.evaluate(`document.querySelector('button[aria-label="查看 Codex 额度详情"]').focus(); true`); await client.key('Enter');
  await until(() => client.evaluate(`${dialog}.length === 1`), 'quota details opened by keyboard');
  assert.equal(await client.evaluate(`Boolean([...${dialog}].at(-1).querySelector('[role=tablist]'))`), false, 'reopened quota details have no tabs');
  await client.key('Escape');
  await until(() => client.evaluate(`${dialog}.length === 0`), 'keyboard-opened quota details closed');
  await until(() => client.evaluate('document.activeElement.getAttribute("aria-label") === "查看 Codex 额度详情"'), 'keyboard quota detail restores trigger focus');
  for (const [value, heading] of [['en', 'Performance'], ['ja', 'パフォーマンス分析'], ['ko', '성능 분석']]) {
    await client.evaluate('window.dispatchEvent(new CustomEvent("tud:open-settings", { detail: { tab: "appearance" } })); true');
    await client.click(`document.querySelector('input[name="locale-preference"][value="${value}"]').closest('label')`);
    await until(() => localeState().resolved === value, `locale ${value}`);
    await client.key('Escape');
    await until(() => client.evaluate(`${dialog}.length === 0`), 'settings close before localized page');
    await route('/performance');
    await until(() => client.evaluate(`document.querySelector('h1')?.textContent === ${JSON.stringify(heading)}`), `localized performance ${value}`);
    assert.ok(!/\binsights\.[a-z]/.test(await body()));
    if (value === 'en') {
      await window.setSize(390, 780);
      await until(() => client.evaluate('innerWidth === 390 && [...document.querySelectorAll(".recharts-wrapper")].every(el => el.getBoundingClientRect().width <= innerWidth)'), 'responsive chart sizes settle at 390px');
      await fits(); await snapshot('desktop-performance-english-narrow'); await window.setSize(1000, 920);
    }
  }
  checks.push('desktop-token-unit-preference-and-four-locales');

  assert.deepEqual(client.errors, []);
  assert.ok(calls.some(call => call.route.startsWith('/functions/tud-performance')));
  assert.ok(calls.some(call => call.route === '/functions/tud-local-admin/backup' && call.method === 'POST'));
  await writeFile(path.join(output, 'results.json'), JSON.stringify({ ok: true, checks, calls, output }, null, 2));
  console.log(JSON.stringify({ ok: true, checks, output }));
}
const deadline = setTimeout(() => app.exit(2), 120_000);
void app.whenReady().then(async () => {
  ({ createLocalApiApp, BucketStore, applyRemotePricingOverlay, createAggregateCache, verifyDataBackup } = await import('../../../packages/core/dist/index.js'));
  ({ DEFAULT_QUOTA_PREFERENCES } = await import('../../../packages/core/dist/quota/shared/quota.js'));
  await main();
}).catch(async error => {
  console.error(error);
  await writeFile(path.join(output, 'error.txt'), String(error.stack ?? error));
  await writeFile(path.join(output, 'calls.json'), JSON.stringify(calls, null, 2));
  if (client) { await writeFile(path.join(output, 'failure.txt'), await body()).catch(() => {}); await snapshot('failure').catch(() => {}); }
  process.exitCode = 1;
}).finally(() => { clearTimeout(deadline); client?.close(); window?.destroy(); app.exit(process.exitCode ?? 0); });
