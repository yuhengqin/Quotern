import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixtureApp as app, FixtureWindow as BrowserWindow, fixtureIpc as ipcMain } from './renderer-fixture.mjs';
import { connectPage, unusedPort, wait } from './desktop-cdp.mjs';
import { registerAppearanceFixture } from './appearance-fixture.mjs';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspace = path.resolve(desktop, '../..');
const output = path.join(workspace, `.quotern-dev/tray-regressions-${Date.now()}`);
assert.ok(!existsSync(output));
await mkdir(path.join(output, 'profile'), { recursive: true });
app.setPath('userData', path.join(output, 'profile'));
process.env.QUOTERN_DATA_DIR = path.join(output, 'data');
process.env.QUOTERN_CONFIG_HOME = path.join(output, 'config-home');
process.env.QUOTERN_DEV_ISOLATED = '1';
const debugPort = await unusedPort();
app.commandLine.appendSwitch('lang', 'zh-CN');
app.commandLine.appendSwitch('remote-debugging-port', String(debugPort));
app.on('window-all-closed', () => {});

const clients = [];
const until = async (predicate, label) => {
  for (let n = 0; n < 150; n++) {
    if (await predicate()) return;
    await wait(50);
  }
  throw new Error('Timed out: ' + label);
};

async function connect(win) {
  let target;
  await until(async () => {
    const pages = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    target = pages.find((page) => page.type === 'page' && page.url === win.webContents.getURL());
    return Boolean(target);
  }, 'debug target');
  const client = await connectPage(target, { waitForActionability: true });
  clients.push(client);
  await win.webContents.insertCSS('*, *::before, *::after { animation-duration: 0s !important; transition: none !important; }');
  return client;
}

let server;
let trayController;

async function main() {
  const { createLocalApiApp, BucketStore, applyRemotePricingOverlay, resetPricingRuntime } = await import('../../../packages/core/dist/index.js');
  const { DEFAULT_QUOTA_PREFERENCES } = await import('../../../packages/core/dist/quota/shared/quota.js');
  applyRemotePricingOverlay({
    exact: {
      'fixture-one': { input: 10_000, output: 10_000 },
      'fixture-millicent': { input: 100, output: 0 },
      'fixture-nine': { input: 90_000, output: 90_000 },
      'unpriced-regression-model': {},
    },
  });
  const nowSec = Math.floor(Date.now() / 1000);
  const hourDate = new Date();
  hourDate.setUTCMinutes(0, 0, 0);
  const hourIso = hourDate.toISOString();
  const dataDir = path.join(output, 'data');
  await mkdir(path.join(dataDir, 'queue'), { recursive: true });
  const config = {
    deviceId: 'synthetic-tray-regression',
    statsSince: new Date(Date.now() - 30 * 86400_000).toISOString(),
    localCollectSince: new Date(Date.now() - 30 * 86400_000).toISOString(),
    lastSyncAt: new Date().toISOString(),
  };
  await writeFile(path.join(dataDir, 'config.json'), JSON.stringify(config));

  const rows = [
    {
      source: 'claude',
      model: 'fixture-one',
      project: 'Demo',
      hour_start: hourIso,
      input_tokens: 80,
      output_tokens: 20,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 100,
      conversation_count: 1,
    },
    {
      source: 'codex',
      model: 'fixture-nine',
      project: 'Demo',
      hour_start: hourIso,
      input_tokens: 10,
      output_tokens: 90,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 100,
      conversation_count: 1,
    },
  ];
  const store = new BucketStore();
  store.apply(rows);
  await writeFile(path.join(dataDir, `queue/${hourIso.slice(0, 7)}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n'));

  let grokRefreshed = 0;
  const quota = {
    providers: [
      {
        id: 'codex',
        providerId: 'codex',
        label: 'Codex',
        status: 'ready',
        fetchedAt: nowSec,
        queriedAt: nowSec,
        stale: false,
        planLabel: 'Pro',
        message: null,
        resetCredits: null,
        refreshing: false,
        nextRefreshAt: null,
        details: [],
        analyses: {},
        provenance: { source: 'native', observer: 'Codex', observedAt: nowSec, identityVerified: true, accountRef: 'acct-1' },
        windows: [
          { id: 'weekly', label: '7d', durationSeconds: 604800, resetsAt: nowSec + 86400, usedPercent: 40 },
        ],
        service: null,
      },
      {
        id: 'grokbot',
        providerId: 'grokbot',
        label: 'Grok Bot',
        hasAccount: true,
        status: 'unavailable',
        planLabel: null,
        fetchedAt: null,
        queriedAt: nowSec,
        stale: false,
        message: '点击刷新并允许读取 Grok Bot 登录信息',
        windows: [],
        details: [],
        resetCredits: null,
        refreshing: false,
        nextRefreshAt: null,
        analyses: {},
        service: null,
      },
    ],
    preferences: structuredClone(DEFAULT_QUOTA_PREFERENCES),
    notice: null,
  };

  const api = createLocalApiApp({
    dataDir,
    bucketStore: store,
    getConfig: () => config,
    sessionActionsIpc: true,
    quota: {
      getState: () => quota,
      refresh: async (id) => {
        if (id === 'grokbot') grokRefreshed += 1;
        return quota;
      },
      setPreferences: async (patch) => {
        quota.preferences = { ...quota.preferences, ...patch };
        return quota;
      },
    },
  });

  const apiCalls = [];
  let syncResult = 'ready';
  let failHourly = false;
  let failTrend = false;
  const handleApi = async (route, init) => {
    const pathname = new URL(route, 'http://localhost').pathname;
    apiCalls.push(pathname);
    if (pathname === '/functions/tud-sync-status') {
      if (syncResult === 'error') return { status: 500, body: { success: false, message: 'STATUS_FAILURE' } };
      if (syncResult === 'never') return { status: 200, body: { success: true, data: { lastSyncAt: null } } };
    }
    // The hourly request is only made on the older runtime's dataset fallback.
    if (failHourly && pathname === '/functions/tud-usage-dataset') {
      return { status: 404, body: { success: false, data: null } };
    }
    if (failHourly && pathname === '/functions/tud-usage-hourly') {
      return { status: 500, body: { success: false, message: 'HOURLY_ERROR', data: null } };
    }
    if (failTrend && pathname === '/functions/tud-usage-trend') {
      return { status: 500, body: { success: false, message: 'TREND_ERROR', data: null } };
    }
    const response = await api.request(`http://localhost${route}`, init);
    return { status: response.status, body: await response.json() };
  };

  server = createServer(async (req, res) => {
    if (req.url.startsWith('/functions/')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const result = await handleApi(req.url, {
        method: req.method,
        headers: req.headers,
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      });
      res.writeHead(result.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(result.body));
      return;
    }
    const root = path.join(workspace, 'packages/dashboard/dist');
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const file = path.resolve(root, ['/', '/dashboard'].includes(pathname) ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, ''));
    if (!file.startsWith(root + path.sep)) {
      res.writeHead(403).end();
      return;
    }
    try {
      res.writeHead(200, {
        'Content-Type': ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' })[path.extname(file)] ?? 'application/octet-stream',
      }).end(await readFile(file));
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  ipcMain.handle('tud:api-request', (_event, route, init) => handleApi(route, init));
  ipcMain.handle('locale:get', () => ({ preference: 'zh-CN', resolved: 'zh-CN', systemLocale: 'zh-CN' }));
  ipcMain.handle('locale:set', () => ({ preference: 'zh-CN', resolved: 'zh-CN', systemLocale: 'zh-CN' }));
  ipcMain.handle('theme:get', () => ({ mode: 'light', resolved: 'light' }));
  registerAppearanceFixture();
  ipcMain.handle('auto-update:get-state', () => ({ status: 'unsupported', currentVersion: 'fixture' }));
  for (const key of ['autostart:get', 'autostart:get-hidden', 'tray-usage:get']) ipcMain.handle(key, () => false);
  ipcMain.handle('tray-usage-mode:get', () => 'both');
  ipcMain.handle('dashboard-range:get', () => 'last-7-days');
  ipcMain.handle('dashboard-range:set', (_e, v) => v);
  ipcMain.handle('dsh-pet:navigation-get', () => null);
  ipcMain.handle('quota:get', () => quota);
  ipcMain.handle('quota:refresh', async (_e, id) => { if (id === 'grokbot') grokRefreshed += 1; return quota; });
  ipcMain.handle('quota:set', async (_e, patch) => { quota.preferences = { ...quota.preferences, ...patch }; return quota; });
  ipcMain.handle('share-backgrounds:request', () => []);

  // 1. CLI Dashboard shows locked/unavailable Grok Bot card when hasAccount=true
  const cliWin = new BrowserWindow({ width: 1120, height: 900, show: true });
  await cliWin.loadURL(`http://127.0.0.1:${server.address().port}/dashboard`);
  const cli = await connect(cliWin);
  await until(() => cli.evaluate('document.body.innerText.includes("Grok Bot")'), 'CLI Dashboard shows locked Grok Bot card');
  assert.ok(await cli.evaluate('document.body.innerText.includes("点击刷新并允许读取 Grok Bot 登录信息")'));

  // 1b. CLI Dashboard surfaces error & dashes instead of fabricated token-share split when exact trend returns HTTP 500
  await until(() => cli.evaluate('Boolean(document.querySelector(\'[aria-label="总 Token 200"]\'))'), 'CLI Dashboard initial total ready');
  failTrend = true;
  await cli.click('document.querySelector("button[aria-haspopup=listbox]")');
  await until(() => cli.evaluate('Boolean(document.querySelector("[role=option]"))'), 'CLI tool dropdown opens');
  await cli.click('[...document.querySelectorAll("[role=option]")].find(el => el.textContent.toLowerCase().includes("claude"))');
  await cli.key('Escape');
  await until(
    () => cli.evaluate('Boolean(document.querySelector(\'[aria-label="输入 Token —"]\') && document.querySelector(\'[aria-label="输出 Token —"]\') && document.querySelector(\'[aria-label="总 Token —"]\'))'),
    'CLI Dashboard shows dash placeholders when exact filtered trend returns HTTP 500',
  );
  const cliErrText = await cli.evaluate('document.body.innerText');
  assert.ok(cliErrText.includes('失败') || cliErrText.includes('无法') || cliErrText.includes('TREND_ERROR'), 'CLI Dashboard shows error banner on filtered trend HTTP 500');
  const cliBadLabels = await cli.evaluate('[...document.querySelectorAll("[aria-label]")].map(el => el.getAttribute("aria-label"))');
  assert.equal(cliBadLabels.some((l) => String(l).includes('45') || String(l).includes('55')), false, 'must never display fabricated token-share 45/55 metrics on exact trend failure');
  failTrend = false;
  cliWin.destroy();

  // 2. Tray setup
  trayController = await import('./renderer-fixture-windows.mjs');
  trayController.createTrayPopover();
  await trayController.showQuotaPopover();
  const panel = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('view=tray-popover'));
  assert.ok(panel, 'tray panel created');
  const tray = await connect(panel);
  await until(() => tray.evaluate('document.body.innerText.includes("总 Token")'), 'tray default rendered');

  const footer = "document.querySelector('footer')";
  const syncCheck = footer + ".querySelector('svg.text-success')";
  await until(() => tray.evaluate(`Boolean(${syncCheck})`), 'successful sync has a checkmark');
  syncResult = 'error';
  await tray.evaluate("window.dispatchEvent(new Event('focus'))");
  await until(() => tray.evaluate(`${footer}.innerText.includes('无法读取同步状态')`), 'failed sync status is explicit');
  assert.equal(await tray.evaluate(`Boolean(${syncCheck})`), false);
  assert.equal(await tray.evaluate(`${footer}.innerText.includes('最近同步') && !${footer}.innerText.includes('从未')`), true);
  syncResult = 'never';
  await tray.click(`[...${footer}.querySelectorAll('button')].find(el => el.innerText.includes('重试'))`);
  await until(() => tray.evaluate(`${footer}.innerText.includes('从未') && !${syncCheck}`), 'never synced is distinct from failure and success');
  syncResult = 'ready';
  await tray.evaluate("window.dispatchEvent(new Event('focus'))");
  await until(() => tray.evaluate(`Boolean(${syncCheck})`), 'sync status recovers on focus');

  // 3. Edit button has single keyboard focus stop & Enter toggles customization section
  panel.show();
  panel.focus();
  const headerFocusInfo = await tray.evaluate(`(() => {
    const header = document.querySelector('.tray-popover__header');
    const focusables = [...header.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')];
    return focusables.map(el => ({ tag: el.tagName, role: el.getAttribute('role'), aria: el.getAttribute('aria-label') }));
  })()`);
  assert.equal(headerFocusInfo.length, 2, 'header only has Edit button and ThemeToggle button in Tab order');
  await tray.evaluate('document.querySelector(".tray-popover__header button").focus()');
  await tray.key('Enter');
  await until(() => tray.evaluate('Boolean(document.querySelector(\'section[aria-label="自定义用量概览"]\'))'), 'Enter opens customize section directly');
  await tray.key('Enter');
  await until(() => tray.evaluate('!document.querySelector(\'section[aria-label="自定义用量概览"]\')'), 'Enter closes customize section directly');

  // 4. 7D tool filter computes exact $1 instead of $5 token-share average
  await tray.click('document.querySelector("button[aria-haspopup=listbox]")');
  await until(() => tray.evaluate('Boolean(document.querySelector("[role=option]"))'), 'tool dropdown opens');
  await tray.click('[...document.querySelectorAll("[role=option]")].find(el => el.textContent.toLowerCase().includes("claude"))');
  await tray.key('Escape');
  await until(
    () => tray.evaluate('Boolean(document.querySelector(\'[aria-label="预估费用 $1"]\') && document.querySelector(\'[aria-label="总 Token 100"]\') && document.querySelector(\'[aria-label="输入 Token 80"]\') && document.querySelector(\'[aria-label="输出 Token 20"]\'))'),
    '7D filter displays exact $1 and 80/20/100 tokens for claude',
  );
  const claudeLabels = await tray.evaluate('[...document.querySelectorAll("[aria-label]")].map(el => el.getAttribute("aria-label"))');
  assert.equal(claudeLabels.some((label) => String(label).includes('$5')), false, 'must never show averaged $5');
  // Clear filter back to all tools
  await tray.click('document.querySelector("button[aria-haspopup=listbox]")');
  await until(() => tray.evaluate('Boolean(document.querySelector("[role=option]"))'), 'tool dropdown reopens');
  await tray.click('[...document.querySelectorAll("[role=option]")].find(el => el.textContent.toLowerCase().includes("claude"))');
  await tray.key('Escape');
  await until(() => tray.evaluate('Boolean(document.querySelector(\'[aria-label="预估费用 $10"]\'))'), '7D filter restores combined $10');

  // 5. Today hourly HTTP 500 surfaces error instead of $0/0 cards alongside models
  failHourly = true;
  await tray.click('[...document.querySelectorAll("[role=tab]")].find(el => el.id === "today" || el.dataset.key === "today" || el.textContent.includes("今天"))');
  await until(() => tray.evaluate('document.body.innerText.includes("用量数据加载失败，请稍后重试。")'), 'Today hourly error surfaces cleanly');
  const todayErrorText = await tray.evaluate('document.body.innerText');
  assert.equal(todayErrorText.includes('HOURLY_ERROR'), false, 'raw transport errors are not user-facing');
  assert.equal(todayErrorText.includes('模型分布'), false, 'metric/model panels must not split into 0s + model rows on hourly error');
  assert.equal(await tray.evaluate('Boolean(document.querySelector(\'[aria-label^="总 Token"]\'))'), false, 'metric cards must not render as 0 alongside hourly error');
  failHourly = false;

  // 6. Disabling all usage modules skips /functions/tud-ensure-local-range & usage calls on reload
  const allOff = {
    version: 1,
    visibility: {
      subscriptions: false,
      cost: false,
      totalTokens: false,
      inputTokens: false,
      outputTokens: false,
      trend: false,
      tools: false,
      models: false,
      activity: false,
    },
  };
  await tray.evaluate(`localStorage.setItem('quotern:tray-overview', ${JSON.stringify(JSON.stringify(allOff))}); true`);
  apiCalls.length = 0;
  await panel.loadURL(panel.webContents.getURL());
  await panel.webContents.insertCSS('*, *::before, *::after { animation-duration: 0s !important; transition: none !important; }');
  await until(() => tray.evaluate('document.body.innerText.includes("恢复默认显示")'), 'all-off fallback rendered');
  await wait(300);
  const blockedUsageCalls = apiCalls.filter((p) =>
    p === '/functions/tud-ensure-local-range' ||
    p.startsWith('/functions/tud-usage-') ||
    p === '/functions/tud-account-usage-summary',
  );
  assert.deepEqual(blockedUsageCalls, [], 'no usage or ensure-local-range requests allowed when usage modules are disabled');

  // 7. Hidden subscriptions keeps 0 card height AND still opens notification targets
  const hiddenQuotaHeight = await tray.evaluate('document.querySelector(\'[aria-label="订阅额度"]\')?.getBoundingClientRect().height ?? 0');
  assert.equal(hiddenQuotaHeight, 0, 'hidden subscriptions section contributes 0 height');
  await trayController.showQuotaPopover({ providerId: 'codex', providerType: 'codex', accountRef: 'acct-1', windowId: 'weekly' });
  panel.focus();
  await until(() => tray.evaluate('Boolean(document.querySelector("[role=dialog]")) && document.activeElement?.dataset.quotaWindow === "weekly"'), 'notification opens target dialog even when subscriptions hidden');
  await tray.key('Escape');
  await until(() => tray.evaluate('!document.querySelector("[role=dialog]")'), 'notification dialog closes cleanly');

  // 8. Tray shows "未知" instead of "$0" when Core reports unknown cost / unpriced tokens
  store.apply([
    { ...rows[0], input_tokens: 0, output_tokens: 0, total_tokens: 0, conversation_count: 0 },
    { ...rows[1], input_tokens: 0, output_tokens: 0, total_tokens: 0, conversation_count: 0 },
    {
      source: 'codex',
      model: 'unpriced-regression-model',
      project: 'Demo',
      hour_start: hourIso,
      input_tokens: 7,
      output_tokens: 5,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 12,
      conversation_count: 1,
    },
  ]);
  await tray.evaluate("localStorage.removeItem('quotern:tray-overview'); true");
  await panel.loadURL(panel.webContents.getURL());
  await panel.webContents.insertCSS('*, *::before, *::after { animation-duration: 0s !important; transition: none !important; }');
  await until(() => tray.evaluate('Boolean(document.querySelector(\'[aria-label="预估费用未知"]\') && document.querySelector(\'[aria-label="总 Token 12"]\'))'), 'Tray displays unknown cost instead of $0 for 12 unpriced tokens');
  assert.equal(await tray.evaluate('Boolean(document.querySelector(\'[aria-label="预估费用 $0"]\'))'), false, 'must never display $0 when all tokens are unpriced');
  await tray.click('document.querySelector("button[aria-haspopup=listbox]")');
  await until(() => tray.evaluate('Boolean(document.querySelector("[role=option]"))'), 'Tray dropdown opens for unpriced tool');
  await tray.click('[...document.querySelectorAll("[role=option]")].find(el => el.textContent.toLowerCase().includes("codex"))');
  await tray.key('Escape');
  await until(() => tray.evaluate('Boolean(document.querySelector(\'[aria-label="预估费用未知"]\'))'), 'Tray filtered view displays unknown cost instead of $0 for 12 unpriced tokens');
  assert.equal(await tray.evaluate('Boolean(document.querySelector(\'[aria-label="预估费用 $0"]\'))'), false, 'filtered Tray view must never display $0 for unpriced tokens');

  // 9. Tray shows partial-cost indicator alongside known subtotal ($1 + 12 unpriced tokens) and chart notice
  store.apply([
    { ...rows[0], input_tokens: 0, output_tokens: 0, total_tokens: 0, conversation_count: 0 },
    { ...rows[1], input_tokens: 0, output_tokens: 0, total_tokens: 0, conversation_count: 0 },
    {
      source: 'codex',
      model: 'unpriced-regression-model',
      project: 'Demo',
      hour_start: hourIso,
      input_tokens: 0,
      output_tokens: 0,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 0,
      conversation_count: 0,
    },
    rows[0],
    {
      source: 'claude',
      model: 'unpriced-regression-model',
      project: 'Demo',
      hour_start: hourIso,
      input_tokens: 7,
      output_tokens: 5,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 12,
      conversation_count: 1,
    },
  ]);
  await panel.loadURL(panel.webContents.getURL());
  await panel.webContents.insertCSS('*, *::before, *::after { animation-duration: 0s !important; transition: none !important; }');
  await until(() => tray.evaluate('Boolean(document.querySelector(\'[aria-label="总 Token 112"]\'))'), 'Tray loads mixed priced + unpriced rows');
  await tray.click('document.querySelector("button[aria-haspopup=listbox]")');
  await until(() => tray.evaluate('Boolean(document.querySelector("[role=option]"))'), 'Tray dropdown opens for mixed claude filter');
  await tray.click('[...document.querySelectorAll("[role=option]")].find(el => el.textContent.toLowerCase().includes("claude"))');
  await tray.key('Escape');
  await until(
    () => tray.evaluate('Boolean(document.querySelector(\'[aria-label="已知小计 ≥ $1 · 部分用量未计价"]\'))'),
    'Tray filtered view marks partial unpriced cost alongside $1 subtotal',
  );
  assert.equal(
    await tray.evaluate('Boolean(document.querySelector(\'[aria-label="预估费用 $1"]\'))'),
    false,
    'must never expose bare "预估费用 $1" aria-label when 12 tokens are unpriced',
  );
  assert.ok(await tray.evaluate('document.body.innerText.includes("部分用量未计价")'));
  await tray.click('[...document.querySelectorAll(\'[role="tab"]\')].find(el => el.textContent.trim() === "费用")');
  await until(
    () => tray.evaluate('document.body.innerText.includes("部分用量未计价；费用显示已知小计")'),
    'Tray cost chart displays partial unpriced footnote',
  );

  // 10. Sub-cent ($0.001) + 12 unpriced tokens renders > $0 on BOTH main card and daily cost chart tooltip (never $0)
  store.apply([
    { ...rows[0], input_tokens: 0, output_tokens: 0, total_tokens: 0, conversation_count: 0 },
    {
      source: 'claude',
      model: 'fixture-millicent',
      project: 'Demo',
      hour_start: hourIso,
      input_tokens: 10,
      output_tokens: 0,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 10,
      conversation_count: 1,
    },
  ]);
  await panel.loadURL(panel.webContents.getURL());
  await panel.webContents.insertCSS('*, *::before, *::after { animation-duration: 0s !important; transition: none !important; }');
  await until(
    () => tray.evaluate('Boolean(document.querySelector(\'[aria-label="已知小计 > $0 · 部分用量未计价"]\'))'),
    'Tray card displays > $0 with partial unpriced indicator',
  );
  await tray.click('[...document.querySelectorAll(\'[role="tab"]\')].find(el => el.textContent.trim() === "费用")');
  await until(
    () => tray.evaluate('document.body.innerText.includes("部分用量未计价；费用显示已知小计") && Boolean(document.querySelector(".recharts-surface"))'),
    'Daily cost chart renders for $0.001 + unpriced day',
  );
  // Move pointer across today's bar at the right edge of the 7D cost chart to verify tooltip shows > $0 rather than $0.
  const chartBox = await tray.evaluate(`(() => {
    const svg = document.querySelector('.recharts-wrapper svg.recharts-surface');
    if (!svg) return null;
    svg.scrollIntoView({ block: 'center', inline: 'nearest' });
    const r = svg.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  })()`);
  assert.ok(chartBox && chartBox.width > 0, 'Daily cost chart SVG bounds present');
  let sawSubCentTooltip = false;
  for (const frac of [0.95, 0.92, 0.88, 0.85, 0.80]) {
    await tray.call('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: chartBox.left + chartBox.width * frac,
      y: chartBox.top + chartBox.height * 0.5,
    });
    await wait(80);
    const tipText = await tray.evaluate('document.querySelector(".recharts-tooltip-wrapper")?.innerText ?? ""');
    if (tipText.includes('> $0')) {
      assert.equal(/(^|\s)\$0(\s|$)/.test(tipText.replaceAll('> $0', '')), false, `tooltip must never show $0 for $0.001: ${tipText}`);
      sawSubCentTooltip = true;
      break;
    }
  }
  assert.ok(sawSubCentTooltip, 'hovering today point on daily cost chart must display > $0 in tooltip');

  console.log('Tray & Dashboard UI regressions verified: CLI GrokBot card, CLI exact-trend 500 dashes, zero-fetch hidden modules, single-focus Edit button, exact 7D $1 filtering, Today hourly error propagation, hidden-subscriptions quota navigation, Tray unknown cost, Tray partial-unpriced cost, and $0.001 chart tooltip.');
  for (const client of clients) assert.deepEqual(client.errors, []);
}

const deadline = setTimeout(() => {
  console.error('Tray regressions smoke exceeded 120 seconds');
  app.exit(2);
}, 120_000);

void app.whenReady()
  .then(main)
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    for (const client of clients) client.close();
    trayController?.destroyTrayPopover?.();
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.destroy();
    }
    server?.closeAllConnections?.();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    await rm(output, { recursive: true, force: true }).catch(() => {});
    const coreMod = await import('../../../packages/core/dist/index.js').catch(() => null);
    coreMod?.resetPricingRuntime?.();
    clearTimeout(deadline);
    app.exit(process.exitCode ?? 0);
  });
