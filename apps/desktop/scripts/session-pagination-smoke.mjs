// Built HTTP and IPC renderer acceptance against real Core query routes and synthetic metadata.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixtureApp as app, FixtureWindow as BrowserWindow, fixtureIpc as ipcMain } from './renderer-fixture.mjs';
import { registerAppearanceFixture } from './appearance-fixture.mjs';
import { createLocalApiApp, BucketStore } from '../../../packages/core/dist/index.js';
import { buildAchievementFacts } from '../../../packages/core/dist/achievements/facts.js';
import { evaluateAchievements } from '../../../packages/core/dist/achievements/evaluate.js';
import { DEFAULT_QUOTA_PREFERENCES } from '../../../packages/core/dist/quota/shared/quota.js';
import { connectPage, unusedPort, wait } from './desktop-cdp.mjs';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspace = path.resolve(desktop, '../..');
const output = path.resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? path.join(workspace, `.quotern-dev/session-pagination-ui-${Date.now()}-${process.pid}`));
const dashboardOnly = process.argv.includes('--dashboard-fixes-only');
const heatmapOnly = process.argv.includes('--heatmap-legend-only');
const helpOnly = process.argv.includes('--help-hover-only');
assert.ok(!existsSync(output), 'Use a fresh acceptance directory');
await mkdir(path.join(output, 'profile'), { recursive: true });
app.setPath('userData', path.join(output, 'profile'));
app.on('window-all-closed', () => {});
const debugPort = await unusedPort();
app.commandLine.appendSwitch('lang', 'zh-CN');
app.commandLine.appendSwitch('remote-debugging-port', String(debugPort));
const referenceTime = '2026-10-25T12:00:00Z';
const longProject = 'https://ghuntley.com/allocations/a-very-long-project-name-with-a-recognizable-ending';
const parentTitle = '评估桌面宠物复刻可行性';
const longModel = 'model-with-a-very-long-selected-name-for-compact-related-session-filters';
const displayTitles = { 74: parentTitle, 72: '检查 REA MCP 可用性', 71: '规划云服务器演示部署', 70: '查找 Windows 安装目录选项', 69: '分析 AgentGauge 可吸收功能', 68: '适配桌面宠物交互', 79: '调研交互方案' };
const messages = [], observations = [], evidence = [], titles = [];
for (let index = 0; index < 84; index++) {
  const child = index >= 75, sessionId = `fixture-${index}`, timestamp = new Date(Date.parse('2026-10-25T03:00:00Z') + index * 60_000).toISOString();
  const parentId = index === 75 ? 'fixture-0' : index >= 80 ? `fixture-${index - 1}` : 'fixture-74';
  const tokens = index === 83 ? 9_999_999_999 : (100 + index) * 100_000;
  messages.push({ source: 'claude', sessionId, id: sessionId, role: 'assistant', timestamp, projectLabel: index === 72 ? longProject : index === 74 || child ? 'Quotern' : index % 2 ? 'Alpha' : 'Beta' });
  observations.push({ source: 'claude', sessionId, id: sessionId, timestamp, model: index === 79 ? longModel : index >= 80 ? 'model-b' : index % 2 ? 'model-a' : 'model-b', tokens, usageKnown: true, costUsd: index === 83 ? 123456.78 : index / 4, costKind: 'recorded', tokenParts: { input_tokens: tokens - 20, output_tokens: 20, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0 }, billing: { service: 'anthropic', mode: 'api', accountRef: null, evidence: 'recorded' } });
  evidence.push({ source: 'claude', sessionId, id: 'meta', timestamp, kind: 'metadata', ...(child ? { parentId, relationKind: 'subagent' } : {}),
    ...(index === 76 ? { agentNickname: 'Ada', agentRole: 'explorer' } : index === 77 ? { agentRole: 'reviewer' } : index === 80 ? { agentNickname: 'Grace-with-a-very-long-trusted-agent-nickname', agentRole: 'code_explorer-with-a-very-long-role' } : {}) });
  if (index !== 73 && (index < 76 || index === 79)) titles.push([JSON.stringify(['claude', sessionId]), { title: displayTitles[index] ?? (child ? `Child ${index}` : `Fixture ${index}`), priority: 2 }]);
}
const bucketStore = new BucketStore();
const timingEvents = [
  { source: 'claude', sessionId: 'fixture-74', id: 'task-start', kind: 'user', timestamp: '2026-10-25T04:02:00Z' },
  { source: 'claude', sessionId: 'fixture-74', id: 'task-end', kind: 'activity', timestamp: '2026-10-25T04:14:00Z' },
];
if (dashboardOnly || heatmapOnly || helpOnly) {
  const bucket = (source, model, project, tokens, reportedCost) => ({
    source, model, project, hour_start: '2026-10-25T03:00:00Z', input_tokens: tokens,
    output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0, total_tokens: tokens, conversation_count: 1,
    ...(reportedCost == null ? {} : { reported_cost_usd: reportedCost }),
  });
  bucketStore.apply([
    { ...bucket('cursor', 'model-a', longProject, 1_000_000, 715.06), input_tokens: 650_000, output_tokens: 100_000,
      cached_input_tokens: 200_000, cache_creation_input_tokens: 30_000, reasoning_output_tokens: 20_000 },
    bucket('cursor', 'tiny-reported-model', 'Tiny', 1_000, 0.004),
    bucket('claude', 'gpt-4o-mini', 'Tiny', 10, null),
    ...['Beta', 'Gamma', 'Delta', 'Epsilon', 'unknown'].map((project, i) => bucket('cursor', i === 4 ? longModel : 'free-model-' + i, project, 500 + i, i === 0 ? 0.006 : 0.001)),
  ]);
}
const facts = buildAchievementFacts([], [], [], new Date(referenceTime));
const achievementSnapshot = evaluateAchievements(facts);
if (heatmapOnly) achievementSnapshot.summary.activeDays = 1;
const demo = { schemaVersion: 1, readOnly: true, referenceTime, exportedAt: referenceTime, collectSince: '2026-10-01T00:00:00Z', lastSyncAt: referenceTime, buckets: [], pricing: { builtin: { exact: { 'openai/pricing-fixture': { input: 1, output: 2 }, 'anthropic/pricing-fixture': { input: 2, output: 3 } } }, overlay: null },
  history: { messages, observations, timingEvents, evidence, titles, codexParents: [], missingSources: [] },
  achievements: { ...achievementSnapshot, earned: [], preferences: { showcaseIds: [], celebrationsEnabled: false }, unreadIds: [], coverage: { fromDate: '2026-10-01', asOfDate: '2026-10-25', timeZone: 'Asia/Shanghai', missingSessionSources: [], projectSources: [] } } };
const hono = createLocalApiApp({ dataDir: path.join(output, 'must-not-create'), bucketStore, demo, getConfig: () => ({ deviceId: 'fixture', statsSince: demo.collectSince, localCollectSince: demo.collectSince }) });
const calls = [], clients = [], windows = [], checks = [];
let failurePage = 0, server;
async function api(route, init = {}) {
  const url = new URL(route, 'http://localhost');
  calls.push({ path: url.pathname, query: Object.fromEntries(url.searchParams) });
  if (heatmapOnly && url.pathname === '/functions/tud-achievements' && init.method === 'POST') return { status: 200, body: { success: true, message: 'ok', data: { snapshot: demo.achievements } } };
  // Opening the ordinary dashboard asks to ensure its collection range. Keep
  // this synthetic, read-only fixture in place instead of starting collection.
  if (url.pathname === '/functions/tud-ensure-local-range') return { status: 200, body: { success: true, message: 'ok', data: { expanded: false, localCollectSince: demo.collectSince, statsSince: demo.collectSince, sync: null, message: 'fixture' } } };
  if (url.pathname === '/functions/tud-session-list' && Number(url.searchParams.get('page')) === failurePage) return { status: 500, body: { success: false, message: 'FIXTURE_PAGE_FAILURE', data: null } };
  const response = await hono.request(route, init);
  const text = await response.text();
  return { status: response.status, body: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : { success: false, message: text, data: null } };
}
const until = async (predicate, label) => { for (let i = 0; i < 100; i++) { if (await predicate()) return; await wait(75); } throw Error('Timed out: ' + label); };
async function captureSettled(window, filename) {
  // A hidden window can still hold the previous compositor frame. Prime capture,
  // invalidate it, then record the repainted state rather than a stale selection.
  await window.webContents.capturePage();
  window.webContents.invalidate();
  await wait(150);
  const image = await window.webContents.capturePage();
  await writeFile(filename, image.toPNG());
  return image.getSize();
}
async function connect(window) {
  // These snapshots verify static layout; hidden-window compositor clocks must
  // not freeze a menu halfway through its exit animation over the next state.
  await window.webContents.insertCSS('*, *::before, *::after { animation: none !important; transition: none !important; }');
  let target;
  await until(async () => { target = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find(item => item.type === 'page' && item.url === window.webContents.getURL()); return Boolean(target); }, 'debugger');
  const client = await connectPage(target); clients.push(client); return client;
}
const activePage = `document.querySelector('footer [aria-current="page"]')?.textContent.trim()`;
const pageButton = page => `document.querySelector('footer button[aria-label="转到第 ${page} 页"]')`;
async function assertSelectTextFits(client, trigger, label) {
  const values = await client.evaluate(`(() => {
    const target = (${trigger}), buttons = target instanceof Element ? [target] : [...target];
    return buttons.filter(button => button.getClientRects().length).map(button => {
      const value = button.querySelector('.select__value, .autocomplete__value');
      const outer = button.getBoundingClientRect(), inner = value.getBoundingClientRect();
      return { text: value.textContent, height: value.clientHeight, scrollHeight: value.scrollHeight,
        lineHeight: parseFloat(getComputedStyle(value).lineHeight),
        centerDelta: Math.abs(inner.top + inner.height / 2 - outer.top - outer.height / 2) };
    });
  })()`);
  assert.ok(values.length > 0, label + ' has visible picker text');
  for (const geometry of values) assert.ok(geometry.height >= geometry.lineHeight && geometry.scrollHeight <= geometry.height + 1 && geometry.centerDelta <= 1,
    label + ' keeps its text complete and vertically centered: ' + JSON.stringify(geometry));
}
const allPickers = 'document.querySelectorAll(".select__trigger, .autocomplete__trigger")';
async function exerciseSearchComposition(client, mode, search) {
  const query = `new URLSearchParams(location.hash.includes('?') ? location.hash.split('?')[1] : location.search).get('q') ?? ''`;
  const state = () => client.evaluate(`({value:(${search}).value,start:(${search}).selectionStart,end:(${search}).selectionEnd,focused:document.activeElement===(${search}),q:(${query}),count:document.querySelector('[data-session-count]').textContent,rows:document.querySelectorAll('[data-session-trigger]').length,busy:document.querySelector('section[aria-label="全部会话"]').getAttribute('aria-busy')})`);
  const listCalls = () => calls.filter(call => call.path.endsWith('/tud-session-list'));
  const compose = text => client.call('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
  const settle = expected => until(async () => { const current = await state(); return current.q === expected && current.busy === 'false'; }, mode + ' committed IME search ' + expected);
  await settle('');
  await client.click(search);
  const initial = await state(), before = listCalls().length;
  for (const text of ['h', 'hui', "hui'hua"]) await compose(text);
  // Leave time for an incorrectly scheduled router/API update to become observable.
  await wait(150);
  const composing = await state();
  assert.equal(composing.q, '', 'unconfirmed pinyin must not update the URL');
  assert.equal(listCalls().length, before, 'unconfirmed pinyin must not request filtered sessions');
  assert.equal(composing.count, initial.count, 'composition preserves the applied result count');
  assert.equal(composing.rows, initial.rows, 'composition preserves the applied results');
  assert.equal(composing.value, "hui'hua");
  await client.call('Input.insertText', { text: '会话' });
  await settle('会话');
  assert.equal(listCalls().length, before + 1, 'confirming composition searches the final value once');
  assert.deepEqual(await client.evaluate(`({value:(${search}).value,start:(${search}).selectionStart,end:(${search}).selectionEnd})`), { value: '会话', start: 2, end: 2 });
  await client.key('Home');
  await client.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  await client.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  const middleBefore = listCalls().length;
  for (const text of ['ce', "ce'shi", "ce'sh", "ce'shi"]) await compose(text);
  await wait(150);
  assert.equal((await state()).q, '会话');
  assert.equal((await state()).value, "会ce'shi话", 'editing pinyin retains the surrounding Chinese text');
  assert.equal(listCalls().length, middleBefore, 'middle composition must not query temporary pinyin');
  await client.call('Input.insertText', { text: '测试' });
  await settle('会测试话');
  assert.deepEqual(await client.evaluate(`({value:(${search}).value,start:(${search}).selectionStart,end:(${search}).selectionEnd,focused:document.activeElement===(${search})})`), { value: '会测试话', start: 3, end: 3, focused: true }, 'confirming in the middle keeps the caret after the inserted characters');
  const cancelBefore = listCalls().length;
  await compose('huil');
  await compose('');
  await wait(150);
  assert.equal((await state()).q, '会测试话');
  assert.equal((await state()).value, '会测试话', 'canceling composition retains the committed text');
  assert.equal(listCalls().length, cancelBefore, 'canceling unchanged composition must not search again');
  const clearBefore = listCalls().length;
  await compose('hui');
  await client.click('document.querySelector(".search-field__clear-button")');
  await settle('');
  assert.equal((await state()).value, '');
  assert.equal(listCalls().slice(clearBefore).some(call => call.query.q?.includes('hui')), false, 'clearing active composition must not search the temporary pinyin');
  for (const clearTarget of [`document.querySelector('button[aria-label="移除筛选：搜索：会话"]')`, `[...document.querySelectorAll('button')].find(button => button.textContent.trim()==='清除筛选')`]) {
    await client.fill(search, '会话');
    await settle('会话');
    const beforeClear = listCalls().length;
    await compose('hui');
    await client.click(clearTarget);
    await settle('');
    assert.equal((await state()).value, '');
    assert.equal(listCalls().slice(beforeClear).some(call => call.query.q?.includes('hui')), false, 'every search-clear entry suppresses discarded composition');
  }
  await client.fill(search, '会话');
  await settle('会话');
  await compose('hui');
  const clearPoint = await client.evaluate(`(()=>{const r=document.querySelector('.search-field__clear-button').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  const reenterBefore = listCalls().length;
  await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...clearPoint });
  await client.call('Input.dispatchMouseEvent', { type: 'mousePressed', ...clearPoint, button: 'left', clickCount: 1 });
  await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: clearPoint.x - 80, y: clearPoint.y, buttons: 1 });
  await wait(150);
  assert.equal((await state()).q, '会话', 'leaving a held clear button is not a final cancellation');
  await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...clearPoint, buttons: 1 });
  await client.call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...clearPoint, button: 'left', clickCount: 1 });
  await settle('');
  assert.equal(listCalls().slice(reenterBefore).some(call => call.query.q?.includes('hui')), false, 'reentering and completing the clear press must not search the discarded pinyin');
  await client.fill(search, '会话');
  await settle('会话');
  await compose('hui');
  await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...clearPoint });
  await client.call('Input.dispatchMouseEvent', { type: 'mousePressed', ...clearPoint, button: 'left', clickCount: 1 });
  await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: clearPoint.x - 80, y: clearPoint.y, buttons: 1 });
  await client.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: clearPoint.x - 80, y: clearPoint.y, button: 'left', clickCount: 1 });
  await settle('会话hui');
  assert.equal((await state()).value, '会话hui', 'canceling a clear press preserves the edited text and resumes searching');
  await client.click('document.querySelector(".search-field__clear-button")');
  await settle('');
  checks.push(mode + '-ime-composition-no-query-commit-once-middle-edit-cancel');
}
async function exercise(window, client, mode) {
  await until(() => client.evaluate(`${activePage}==='4' && document.querySelector('section[aria-label="全部会话"]')?.getAttribute('aria-busy')==='false'`), mode + ' initial server page');
  await assertSelectTextFits(client, allPickers, mode + ' session filters and pagination');
  assert.ok(calls.some(call => call.path.endsWith('session-list') && call.query.page === '4'));
  assert.equal(calls.some(call => call.path.endsWith('session-detail')), false, 'list loading must not fetch details');
  assert.equal(await client.evaluate('document.querySelectorAll("[data-session-trigger]").length'), 12);
  assert.equal(await client.evaluate('document.querySelector("[data-session-count]")?.textContent.trim()'), '75 条主会话 · 含关联共 84 条');
  const { page } = window;
  await page.locator('.session-page .autocomplete__trigger button').click();
  const projectSearch = page.getByPlaceholder('搜索项目');
  await projectSearch.waitFor();
  const options = page.getByRole('listbox').getByRole('option');
  assert.deepEqual(await options.evaluateAll(items => items.map(item => item.querySelector('[title]')?.title ?? item.textContent.trim())),
    ['全部项目', 'Alpha', 'Beta', 'Quotern', longProject], mode + ' projects use all matching sessions, including children');
  assert.deepEqual(await options.evaluateAll(items => items.slice(1).map(item => item.textContent.match(/共 (\d+) 个会话/)?.[1])),
    ['37', '36', '10', '1']);
  await projectSearch.fill('o');
  await until(async () => await options.count() === 2, mode + ' search within project options');
  assert.deepEqual(await options.locator('[title]').evaluateAll(items => items.map(item => item.title)), ['Quotern', longProject]);
  await projectSearch.press('Escape');
  await until(async () => await options.count() === 5, mode + ' clear project search');
  await page.keyboard.press('Escape');
  await projectSearch.waitFor({ state: 'hidden' });
  checks.push(mode + '-session-project-order-and-search');
  await client.evaluate(`(${pageButton(7)}).focus(); true`);
  await client.key('Enter');
  await until(() => client.evaluate(`${activePage}==='7'`), mode + ' keyboard last page');
  assert.equal(await client.evaluate(`document.querySelector('footer button[aria-label="下一页"]').disabled`), true);
  await client.evaluate('history.back(); true');
  await until(() => client.evaluate(`${activePage}==='4'`), mode + ' history restores page');
  await client.fill(`document.querySelector('footer input')`, '2');
  await client.key('Enter');
  await until(() => client.evaluate(`${activePage}==='2'`), mode + ' jump page');
  await client.click(`document.querySelector('footer [aria-haspopup="listbox"]')`);
  await until(() => client.evaluate('Boolean(document.querySelector("[role=listbox]"))'), 'page size menu');
  await client.click(`[...document.querySelectorAll('[role="option"]')].find(el=>el.textContent.includes('24'))`);
  await until(() => client.evaluate(`${activePage}==='1' && (location.search+location.hash).includes('pageSize=24')`), mode + ' capacity resets page');
  assert.equal(await client.evaluate('document.querySelectorAll("[data-session-trigger]").length'), 24);
  const search = `document.querySelector('input[placeholder="名称、项目、模型或会话 ID"]')`;
  // Type real key events: filling the whole value cannot expose a caret reset.
  const typeSearch = async text => {
    for (const key of text) {
      await client.call('Input.dispatchKeyEvent', { type: 'keyDown', key, code: 'Key' + key.toUpperCase(), text: key, unmodifiedText: key });
      await client.call('Input.dispatchKeyEvent', { type: 'keyUp', key, code: 'Key' + key.toUpperCase() });
    }
    await until(() => client.evaluate(`new URLSearchParams(location.hash.includes('?') ? location.hash.split('?')[1] : location.search).get('q')===(${search}).value && document.querySelector('section[aria-label="全部会话"]')?.getAttribute('aria-busy')==='false'`), mode + ' keyboard search settles');
  };
  const searchKey = async (key, windowsVirtualKeyCode) => {
    await client.call('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode });
    await client.call('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode });
  };
  const caret = () => client.evaluate(`({value:(${search}).value,start:(${search}).selectionStart,end:(${search}).selectionEnd,focused:document.activeElement===(${search})})`);
  await client.click(search);
  await typeSearch('quotern');
  assert.equal((await caret()).value, 'quotern', 'keyboard entry keeps every character');
  await client.key('Home');
  await searchKey('ArrowRight', 39);
  await searchKey('ArrowRight', 39);
  assert.equal((await caret()).start, 2, 'keyboard positions the caret inside the query');
  await typeSearch('x');
  assert.deepEqual(await caret(), { value: 'quxotern', start: 3, end: 3, focused: true }, 'inserting inside the query preserves the caret after asynchronous URL updates');
  await typeSearch('y');
  assert.deepEqual(await caret(), { value: 'quxyotern', start: 4, end: 4, focused: true }, 'continued typing stays at the insertion point');
  await searchKey('Backspace', 8);
  await until(() => client.evaluate(`(${search}).value==='quxotern' && document.querySelector('section[aria-label="全部会话"]')?.getAttribute('aria-busy')==='false'`), mode + ' middle backspace settles');
  assert.deepEqual(await caret(), { value: 'quxotern', start: 3, end: 3, focused: true }, 'deleting inside the query preserves the caret');
  await client.click('document.querySelector(".search-field__clear-button")');
  await until(() => client.evaluate(`(${search}).value==='' && document.querySelector('section[aria-label="全部会话"]')?.getAttribute('aria-busy')==='false'`), mode + ' keyboard search clears');
  checks.push(mode + '-keyboard-search-middle-insert-backspace-caret');
  await exerciseSearchComposition(client, mode, search);
  await client.fill(search, parentTitle);
  await until(() => client.evaluate('document.querySelectorAll("[data-session-trigger]").length===1 && document.querySelector("[data-session-count]")?.textContent.trim()==="1 条主会话"'), mode + ' search before paging');
  assert.equal(await client.evaluate(`document.activeElement===${search}`), true, 'search retains focus during asynchronous queries');
  const before = calls.filter(call => call.path.endsWith('session-detail')).length;
  await client.click('document.querySelector("[data-session-trigger]")');
  await until(() => client.evaluate('Boolean(document.querySelector("[role=dialog] table"))'), mode + ' on-demand detail');
  assert.equal(calls.filter(call => call.path.endsWith('session-detail')).length, before + 1);
  assert.equal(calls.at(-1).path.includes('session-activity'), false);
  await client.click(`document.querySelector('button[aria-label="关闭会话详情"]')`);
  await until(() => client.evaluate('!document.querySelector("[role=dialog]")'), 'close detail');
  await client.fill(search, ' ');
  await until(() => client.evaluate('document.querySelectorAll("[data-session-trigger]").length===24'), 'restore full result');
  failurePage = 2;
  await client.click(pageButton(2));
  await until(() => client.evaluate('document.body.innerText.includes("会话读数暂未更新")'), mode + ' failed page feedback');
  assert.equal(await client.evaluate(`[...document.querySelectorAll('button')].find(el => el.textContent.includes('CSV'))?.disabled`), true, 'failed filters must not export different data');
  assert.equal(await client.evaluate(`Boolean(document.querySelector('[data-session-trigger]')?.closest('[inert]'))`), true, 'failed filters must not open a previous result');
  assert.equal(await client.evaluate(`(${pageButton(1)}).disabled`), false, 'a failed page must leave navigation enabled');
  assert.equal(await client.evaluate(`(location.search+location.hash).includes('page=2')`), true, 'old page must not normalize the failed URL');
  failurePage = 0;
  await client.click(`[...document.querySelectorAll('button')].find(el=>el.textContent.trim()==='重试')`);
  await until(() => client.evaluate(`${activePage}==='2' && !document.body.innerText.includes('会话读数暂未更新')`), mode + ' retry failed query directly');
  await client.click(pageButton(1));
  await until(() => client.evaluate(`${activePage}==='1' && !document.body.innerText.includes('FIXTURE_PAGE_FAILURE')`), mode + ' return after failure');
  failurePage = 0;
  await client.click('document.querySelector(".search-field__clear-button")');
  assert.equal(await client.evaluate(`(${search}).value`), '', 'the search clear action restores its placeholder');
  await until(() => client.evaluate('document.querySelector("section[aria-label=全部会话]")?.getAttribute("aria-busy")==="false"'), mode + ' stable first page');
  const row74 = `[...document.querySelectorAll('[data-session-row]')].find(el=>el.querySelector('[data-session-title]')?.textContent===${JSON.stringify(parentTitle)})`;
  const disclosure = `(${row74}).querySelector('[data-session-disclosure]')`;
  assert.equal(await client.evaluate(`Boolean(document.querySelector('button button'))`), false, 'disclosure and detail triggers must not be nested');
  assert.equal(await client.evaluate('document.querySelector("[data-session-sort]").getClientRects().length'), 0, 'wide sorting uses the column headers');
  assert.equal(await client.evaluate(`(${row74}).querySelector('[data-session-duration]').textContent.includes(${JSON.stringify(mode === 'desktop' ? '≈ 12分' : '≈ 12m')})`), true, 'ordinary pages include the estimated task duration before selecting duration sorting');
  assert.equal(await client.evaluate(`document.querySelector('[aria-label="会话显示选项"] button[aria-label^="任务时长"]')===null`), true, 'duration sorting belongs to the column header');
  assert.ok(await client.evaluate('Boolean([...document.querySelectorAll("[data-session-trigger]")].some(el=>el.querySelector("[data-session-title]")?.textContent==="未命名会话" && el.querySelector("[data-session-short-id]")?.textContent==="xture-73"))'), 'unnamed sessions retain a separate short identity');
  const longProjectRow = `[...document.querySelectorAll('[data-session-row]')].find(el=>el.querySelector('[data-session-title]')?.textContent===${JSON.stringify(displayTitles[72])})`;
  assert.equal(await client.evaluate(`(${longProjectRow}).querySelector('[data-session-project]')?.getAttribute('title')`), longProject, 'full project identity remains available');
  assert.equal(await client.evaluate(`[...(${longProjectRow}).querySelectorAll('[data-session-project] > [aria-hidden]')].map(el=>el.textContent).join('').includes('…')`), true, 'long project display preserves both ends');
  assert.equal(await client.evaluate('document.querySelector("[data-session-tokens] > span").getBoundingClientRect().width<=1'), true, 'wide rows do not repeat the Token suffix');
  const heights = await client.evaluate('[...document.querySelectorAll("[data-session-row]")].map(el=>el.firstElementChild.getBoundingClientRect().height)');
  assert.ok(Math.max(...heights) - Math.min(...heights) <= 1, 'collapsed related and standalone rows have equal heights');
  const detailsBeforeDisclosure = calls.filter(call => call.path.endsWith('session-detail')).length;
  await client.evaluate(`(${disclosure}).focus(); true`);
  await client.key('Enter');
  await until(() => client.evaluate(`(${disclosure}).getAttribute('aria-expanded')==='true' && document.querySelectorAll('[data-session-trigger]').length===28`), mode + ' inline keyboard disclosure');
  assert.equal(await client.evaluate('Boolean(document.querySelector("[role=dialog]"))'), false, 'disclosure must not open details');
  assert.equal(calls.filter(call => call.path.endsWith('session-detail')).length, detailsBeforeDisclosure, 'disclosure uses the summary rows');
  const children = `document.getElementById((${disclosure}).getAttribute('aria-controls'))`;
  assert.equal(await client.evaluate(`(${children}).querySelector('[data-related-toolbar] p').textContent`), '关联会话', 'the local filter has a visible scope');
  const child76 = `[...(${children}).querySelectorAll('[data-session-trigger]')].find(el=>el.querySelector('[data-session-short-id]')?.textContent==='xture-76')`;
  assert.equal(await client.evaluate(`(${child76}).querySelector('[data-session-title]').textContent`), 'Ada', 'trusted nickname arrives through the lightweight API');
  assert.equal(await client.evaluate(`(${child76}).querySelector('[data-session-short-id]').textContent`), 'xture-76');
  const aligned = await client.evaluate(`['project','activity','duration','tokens','cost'].map(name=>{ const a=(${row74}).querySelector('[data-session-'+name+']').getBoundingClientRect(),b=(${child76}).querySelector('[data-session-'+name+']').getBoundingClientRect();return {name,delta:Math.abs((name==='tokens'||name==='cost'||name==='duration'?a.right:a.left)-(name==='tokens'||name==='cost'||name==='duration'?b.right:b.left))}; })`);
  assert.ok(aligned.every(item => item.delta <= 1), mode + ' parent/child column alignment: ' + JSON.stringify(aligned));
  assert.equal(await client.evaluate(`(${child76}).querySelector('[data-session-tokens] > span').getBoundingClientRect().width<=1`), true, 'wide descendants inherit the Token header');
  const nestedDisclosure = `(${children}).querySelector('[data-session-disclosure]')`;
  const treeIndent = await client.evaluate(`({arrow:(${nestedDisclosure}).getBoundingClientRect().left-(${disclosure}).getBoundingClientRect().left,icon:(${nestedDisclosure}).parentElement.querySelector('[data-session-name] > :first-child').getBoundingClientRect().left-(${row74}).querySelector('[data-session-name] > :first-child').getBoundingClientRect().left})`);
  assert.ok(treeIndent.arrow >= 16 && Math.abs(treeIndent.icon - treeIndent.arrow) <= 1, 'the child disclosure and icon indent together: ' + JSON.stringify(treeIndent));
  const toolbarGap = await client.evaluate(`(()=>{const bar=(${children}).querySelector('[data-related-toolbar]'),label=bar.querySelector('p').getBoundingClientRect(),control=bar.querySelector('[aria-haspopup=listbox]').getBoundingClientRect();return control.left-label.right;})()`);
  assert.ok(toolbarGap >= 0 && toolbarGap <= 70, 'the local model filter stays beside its heading: ' + toolbarGap);
  await assertSelectTextFits(client, `(${children}).querySelector('[aria-haspopup=listbox]')`, mode + ' related model filter');
  assert.equal(await client.evaluate(`getComputedStyle((${child76}).querySelector('[data-session-short-id]')).fontSize`), '12px', 'short identities stay readable');
  assert.equal(await client.evaluate(`(${child76}).querySelector('[data-session-short-id]').getBoundingClientRect().top>(${child76}).querySelector('[data-session-title]').getBoundingClientRect().top`), true, 'IDs occupy a separate line');
  await client.click(nestedDisclosure);
  await until(() => client.evaluate(`Boolean(document.querySelector('[data-session-depth="2"]'))`), mode + ' second-level disclosure');
  assert.equal(await client.evaluate(`document.querySelector('[data-session-depth="2"] [data-session-project]').getBoundingClientRect().left===(${row74}).querySelector('[data-session-project]').getBoundingClientRect().left`), true, 'grandchildren retain column alignment');
  assert.equal(await client.evaluate(`(${children}).querySelector('[data-related-model]').textContent.includes('model-b')`), true, 'nested single-model branches also use a static label');
  const assertHit = async expression => {
    assert.equal(await client.evaluate(`(()=>{const el=(${expression});el.scrollIntoView({block:'center'});const r=el.getBoundingClientRect();return [r.left+3,r.left+r.width/2,r.right-3].every(x=>document.elementFromPoint(x,r.top+r.height/2)?.closest('[data-session-disclosure]')===el)})()`), true, 'the entire shifted disclosure remains a separate hit target');
  };
  const expandDeep = async () => {
    for (const level of [2, 3, 4]) {
      const target = `document.querySelector('[data-session-depth="${level}"] [data-session-disclosure]')`;
      await assertHit(target);
      await client.click(target);
      await until(() => client.evaluate(`Boolean(document.querySelector('[data-session-depth="${level + 1}"]'))`), mode + ' deep disclosure ' + level);
    }
    assert.equal(await client.evaluate('Boolean(document.querySelector("[role=dialog]"))'), false, 'deep disclosure cannot hit the overlapping detail target');
    assert.equal(calls.filter(call => call.path.endsWith('session-detail')).length, detailsBeforeDisclosure, 'deep expansion never fetches details');
    const lines = await client.evaluate(`[...document.querySelectorAll('[data-session-disclosure][aria-expanded=true]')].map(el=>{const region=document.getElementById(el.getAttribute('aria-controls')),child=region.querySelector('[data-session-disclosure]'),line=region.querySelector('[data-session-tree-line]');return !child || line.getBoundingClientRect().left<=child.getBoundingClientRect().left+1})`);
    assert.ok(lines.every(Boolean), 'tree lines stay outside the child disclosure content even after indent caps');
    const nodeGeometry = await client.evaluate(`[...document.querySelectorAll('[data-session-row]')].flatMap(row=>{const arrow=row.querySelector(':scope > [data-session-open-row] > [data-session-disclosure]');if(!arrow)return [];const a=arrow.getBoundingClientRect(),icon=row.querySelector('[data-session-name] > :first-child').getBoundingClientRect(),p=row.querySelector('[data-session-project]').getBoundingClientRect();return [{depth:row.dataset.sessionDepth,centerDelta:Math.abs(a.top+a.height/2-icon.top-icon.height/2),coversProject:a.left<p.right-1&&a.right>p.left+1&&a.top<p.bottom-1&&a.bottom>p.top+1}]})`);
    assert.ok(nodeGeometry.every(node => node.centerDelta <= 1 && !node.coversProject), 'disclosures align with icons and never cover project text: ' + JSON.stringify(nodeGeometry));
    const lineOverlaps = await client.evaluate(`(()=>{const text=[...document.querySelectorAll('[data-session-project],[data-session-activity],[data-session-tokens],[data-session-cost]')].map(el=>el.getBoundingClientRect());return [...document.querySelectorAll('[data-session-expanded-mark],[data-session-tree-line]')].map(el=>el.getBoundingClientRect()).some(line=>text.some(r=>line.left<r.right && line.right>r.left && line.top<r.bottom && line.bottom>r.top))})()`);
    assert.equal(lineOverlaps, false, 'expanded marks and tree guides never cross metadata or numeric text');
  };
  await expandDeep();
  await client.click(`document.querySelector('[data-session-depth="2"] [data-session-disclosure]')`);
  await client.click(nestedDisclosure);
  await client.click(`(${children}).querySelector('[aria-haspopup=listbox]')`);
  await until(() => client.evaluate('Boolean(document.querySelector("[role=listbox]"))'), 'related model filter');
  await client.click(`[...document.querySelectorAll('[role=option]')].find(el=>el.textContent.trim()==='model-b')`);
  await client.click(disclosure);
  await client.click(disclosure);
  assert.equal(await client.evaluate(`(${children}).querySelector('[aria-haspopup=listbox]').textContent.includes('model-b')`), true, 'collapsing preserves the child model filter');
  await client.click(`(${children}).querySelector('[aria-haspopup=listbox]')`);
  await until(() => client.evaluate('Boolean(document.querySelector("[role=listbox]"))'), 'clear related model filter');
  await client.click(`[...document.querySelectorAll('[role=option]')].find(el=>el.textContent.trim()==='全部模型')`);
  await until(() => client.evaluate(`(${children}).querySelectorAll('[data-session-depth="1"]').length===4 && (${children}).querySelector('[aria-haspopup=listbox]').textContent.includes('全部')`), mode + ' related all-model results');
  await client.click(`(${children}).querySelector('[aria-haspopup=listbox]')`);
  await until(() => client.evaluate('Boolean(document.querySelector("[role=listbox]"))'), mode + ' long model menu');
  await client.click(`[...document.querySelectorAll('[role=option]')].find(el=>el.textContent.trim()===${JSON.stringify(longModel)})`);
  await until(() => client.evaluate(`(${children}).querySelectorAll('[data-session-depth="1"]').length===1`), mode + ' long model selection');
  await assertSelectTextFits(client, `(${children}).querySelector('[aria-haspopup=listbox]')`, mode + ' long selected model');
  await client.click(`(${children}).querySelector('[aria-haspopup=listbox]')`);
  await until(() => client.evaluate('Boolean(document.querySelector("[role=listbox]"))'), mode + ' restore all models menu');
  await client.click(`[...document.querySelectorAll('[role=option]')].find(el=>el.textContent.trim()==='全部模型')`);
  await until(() => client.evaluate(`(${children}).querySelectorAll('[data-session-depth="1"]').length===4`), mode + ' restore all models');
  const childTrigger = `(${nestedDisclosure}).parentElement.querySelector('[data-session-trigger]')`;
  const hoverPoint = await client.evaluate(`(()=>{const el=(${childTrigger});el.scrollIntoView({block:'center'});const r=el.getBoundingClientRect();return {x:r.right-8,y:r.top+r.height/2}})()`);
  await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...hoverPoint });
  assert.notEqual(await client.evaluate(`getComputedStyle((${disclosure}).parentElement).backgroundColor`), await client.evaluate(`getComputedStyle(${childTrigger}).backgroundColor`), 'expanded and hovered rows have distinct backgrounds');
  await captureSettled(window, path.join(output, mode + '-related-hover.png'));
  await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 8, y: 8 });
  await captureSettled(window, path.join(output, mode + '-related.png'));
  await client.evaluate('document.documentElement.classList.add("dark"); true');
  await wait(100);
  await captureSettled(window, path.join(output, mode + '-related-dark.png'));
  await client.evaluate('document.documentElement.classList.remove("dark"); true');
  await client.click(disclosure);
  await client.click(`document.querySelector('button[aria-label="Token · 降序"]')`);
  await until(() => client.evaluate('(location.search+location.hash).includes("sort=tokens") && document.querySelector("section[aria-label=全部会话]")?.getAttribute("aria-busy")==="false"'), mode + ' column sorting');
  await client.click(`document.querySelector('button[aria-label="Token · 升序"]')`);
  await until(() => client.evaluate('(location.search+location.hash).includes("direction=ascending") && document.querySelector("section[aria-label=全部会话]")?.getAttribute("aria-busy")==="false"'), mode + ' column direction');
  await client.click(`document.querySelector('button[aria-label="任务时长 · 降序"]')`);
  await until(() => client.evaluate('(location.search+location.hash).includes("sort=duration") && document.querySelector("section[aria-label=全部会话]")?.getAttribute("aria-busy")==="false"'), mode + ' wide duration sort');
  await client.click(`document.querySelector('button[aria-label="最近活动 · 降序"]')`);
  await until(() => client.evaluate('!document.querySelector("section[aria-label=全部会话]")?.getAttribute("aria-busy")?.includes("true") && document.querySelector("[data-session-count]")?.textContent.includes("75")'), mode + ' restore recent sorting');
  await client.evaluate('document.querySelector("h1").scrollIntoView({block:"start"}); true');
  await wait(150);
  await captureSettled(window, path.join(output, mode + '-pagination.png'));
  await client.call('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: false });
  await client.evaluate('document.querySelector("h1").scrollIntoView({block:"start"}); true');
  await wait(150);
  assert.equal(await client.evaluate('document.querySelector("[data-session-tokens] > span").getBoundingClientRect().width>1'), true, 'stacked rows retain the Token unit');
  await assertSelectTextFits(client, 'document.querySelector("[data-session-sort]")', mode + ' narrow sort filter');
  await client.click('document.querySelector("[data-session-sort]")');
  await until(() => client.evaluate('Boolean(document.querySelector("[role=listbox]"))'), mode + ' narrow combined sorting');
  assert.equal(await client.evaluate('document.querySelectorAll("[role=option]").length'), 8, 'all four sort fields retain both directions');
  await client.click(`[...document.querySelectorAll('[role=option]')].find(el=>el.textContent.trim()==='任务时长 · 升序')`);
  await until(() => client.evaluate('(location.search+location.hash).includes("sort=duration") && (location.search+location.hash).includes("direction=ascending") && document.querySelector("section[aria-label=全部会话]")?.getAttribute("aria-busy")==="false"'), mode + ' narrow duration direction');
  await client.click('document.querySelector("[data-session-sort]")');
  await until(() => client.evaluate('Boolean(document.querySelector("[role=listbox]"))'), mode + ' narrow recent menu');
  await client.click(`[...document.querySelectorAll('[role=option]')].find(el=>el.textContent.trim()==='最近活动 · 降序')`);
  await until(() => client.evaluate('document.querySelector("section[aria-label=全部会话]")?.getAttribute("aria-busy")==="false" && !document.querySelector("[role=listbox]")'), mode + ' restore narrow recent sorting');
  await client.click(disclosure);
  await until(() => client.evaluate(`(${disclosure}).getAttribute('aria-expanded')==='true'`), mode + ' narrow related disclosure');
  await assertSelectTextFits(client, `(${children}).querySelector('[aria-haspopup=listbox]')`, mode + ' narrow related model filter');
  await client.click(nestedDisclosure);
  await until(() => client.evaluate(`Boolean(document.querySelector('[data-session-depth="2"]'))`), mode + ' narrow second-level disclosure');
  assert.equal(await client.evaluate(`(${child76}).querySelector('[data-session-tokens] > span').getBoundingClientRect().width>1`), true, 'narrow descendants keep the Token unit');
  await expandDeep();
  const overlaps = await client.evaluate(`[...document.querySelectorAll('[data-session-depth]')].flatMap(row=>{const trigger=row.querySelector('[data-session-trigger]'),tokens=trigger.querySelector('[data-session-tokens]').getBoundingClientRect();return [...trigger.querySelectorAll('[data-session-name],[data-session-short-id],[data-session-role]')].filter(el=>el.getClientRects().length).map(el=>{const r=el.getBoundingClientRect();return r.left<tokens.right-1 && r.right>tokens.left+1 && r.top<tokens.bottom-1 && r.bottom>tokens.top+1})})`);
  assert.ok(overlaps.every(value => !value), 'deep narrow identity text never overlaps numeric text');
  assert.equal(await client.evaluate(`(${child76}).querySelector('[data-session-title]').scrollWidth<=(${child76}).querySelector('[data-session-title]').clientWidth`), true, 'a short trusted nickname stays fully readable');
  assert.equal(await client.evaluate(`[...document.querySelectorAll('[data-session-short-id]')].every(el=>el.scrollWidth<=el.clientWidth)`), true, 'short IDs remain complete in narrow deep rows');
  await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 8, y: 8 });
  await captureSettled(window, path.join(output, mode + '-related-deep-narrow.png'));
  await client.click(`document.querySelector('[data-session-depth="2"] [data-session-disclosure]')`);
  await until(() => client.evaluate(`!document.querySelector('[data-session-depth="3"]')`), mode + ' restore the ordinary narrow subtree');
  await client.evaluate(`(${row74}).style.scrollMarginTop='16px';(${row74}).scrollIntoView({block:'start'});true`);
  await wait(100);
  assert.equal(await client.evaluate(`(${row74}).firstElementChild.getBoundingClientRect().top>=0`), true, 'the narrow screenshot includes the complete parent row');
  await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 8, y: 8 });
  await wait(100);
  await captureSettled(window, path.join(output, mode + '-related-narrow.png'));
  await client.evaluate('document.querySelector("h1").scrollIntoView({block:"start"}); true');
  await wait(150);
  await captureSettled(window, path.join(output, mode + '-pagination-narrow.png'));
  await client.evaluate('document.querySelector("footer").scrollIntoView({block:"end"}); true');
  await wait(150);
  await captureSettled(window, path.join(output, mode + '-pagination-footer-narrow.png'));
  const overflow = await client.evaluate(`({ viewport: innerWidth, width: document.documentElement.scrollWidth, offenders: [...document.querySelectorAll('body *')].filter(el=>{const rect=el.getBoundingClientRect();return rect.width>0&&rect.right>innerWidth+1}).slice(0,12).map(el=>({tag:el.tagName,classes:el.className,text:el.textContent?.slice(0,80),right:el.getBoundingClientRect().right})) })`);
  assert.ok(overflow.width <= overflow.viewport + 1, mode + ' narrow overflow: ' + JSON.stringify(overflow));
  await client.call('Emulation.clearDeviceMetricsOverride');
  await client.click(pageButton(4));
  await until(() => client.evaluate(`${activePage}==='4' && document.querySelector('section[aria-label="全部会话"]')?.getAttribute('aria-busy')==='false'`), mode + ' single-model parent page');
  const single = `[...document.querySelectorAll('[data-session-row]')].find(el=>el.querySelector('[data-session-title]')?.textContent==='Fixture 0')`;
  await client.click(`(${single}).querySelector('[data-session-disclosure]')`);
  assert.equal(await client.evaluate(`(${single}).querySelector('[data-related-model]').textContent.includes('model-a')`), true, 'one model is a static readable label');
  assert.equal(await client.evaluate(`(${single}).querySelector('[data-session-related] [aria-haspopup=listbox]')===null`), true, 'one model needs no ineffective filter');
  const agentFilter = 'document.querySelector("[aria-label=会话筛选] .select__trigger")';
  await client.click(agentFilter);
  await until(() => client.evaluate('Boolean(document.querySelector("[role=listbox]"))'), mode + ' Agent filter menu');
  await client.click('[...document.querySelectorAll("[role=option]")].find(el => el.textContent.includes("Claude"))');
  await client.key('Escape');
  await until(() => client.evaluate(`(${agentFilter}).textContent.includes('Claude') && !document.querySelector('[role=listbox]') && document.querySelector('section[aria-label=全部会话]')?.getAttribute('aria-busy')==='false'`), mode + ' selected Agent icon');
  await client.call('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: false });
  await assertSelectTextFits(client, agentFilter, mode + ' narrow selected Agent icon');
  await client.call('Emulation.clearDeviceMetricsOverride');
  assert.equal(client.errors.length, 0, JSON.stringify(client.errors));
  checks.push(mode + '-server-paging-keyboard-history-jump-capacity-search-detail-error-narrow', mode + '-counts-inline-relations-labels-units-responsive-sorting', mode + '-related-identities-columns-nesting-models-narrow');
}

async function exerciseCompactFilters(window, client, mode) {
  const navigate = async route => {
    if (mode === 'browser') await window.loadURL(`http://127.0.0.1:${server.address().port}${route}`);
    else await window.loadFile(path.join(desktop, 'out/renderer/index.html'), { hash: route });
    await window.webContents.insertCSS('*, *::before, *::after { animation: none !important; transition: none !important; }');
  };
  for (const width of [1120, 375]) {
    await client.call('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await navigate('/');
    await until(() => client.evaluate('Boolean(document.querySelector("[role=group][aria-label=时间粒度] .select__trigger"))'), mode + ' dashboard trend filters');
    await assertSelectTextFits(client, allPickers, mode + ' dashboard filters ' + width);
    assert.equal(await client.evaluate('document.querySelectorAll("a[href*=billing], [aria-label=费用与余额]").length'), 0, mode + ' removes the platform billing entry');
    const more = window.page.getByRole('button', { name: '更多', exact: true });
    if (await more.isVisible()) await more.click();
    assert.equal(await client.evaluate('Boolean(document.querySelector("a[href*=pricing]"))'), true, mode + ' keeps model pricing navigation');
    assert.equal(await client.evaluate('Boolean(document.querySelector("a[href*=sessions]"))'), true, mode + ' keeps session navigation');
    if (await more.isVisible()) await client.key('Escape');
    assert.equal(await client.evaluate('Boolean(document.querySelector("button[aria-label=设置]"))'), true, mode + ' keeps settings');
    assert.equal(calls.some(call => call.path.startsWith('/functions/tud-billing')), false, mode + ' does not request removed billing endpoints');
    await captureSettled(window, path.join(output, `${mode}-dashboard-${width}.png`));
    await client.click('document.querySelector("button[aria-label=分享]")');
    await until(() => client.evaluate('Boolean(document.querySelector("[role=dialog] .select__trigger"))'), mode + ' share filters');
    await assertSelectTextFits(client, 'document.querySelectorAll("[role=dialog] .select__trigger")', mode + ' share filters ' + width);
    await captureSettled(window, path.join(output, `${mode}-compact-share-${width}.png`));
    await client.key('Escape');
    await until(() => client.evaluate('!document.querySelector("[role=dialog]")'), mode + ' close share');
    await navigate('/pricing');
    await until(() => client.evaluate('Boolean(document.querySelector("[aria-label=价格筛选条件] .autocomplete__trigger"))'), mode + ' pricing filters');
    await assertSelectTextFits(client, allPickers, mode + ' pricing filters ' + width);
    const providerFilter = 'document.querySelector("[aria-label=价格筛选条件] .autocomplete__trigger")';
    const providerButton = `(${providerFilter}).querySelector('button')`;
    await until(() => client.evaluate(`Boolean((${providerFilter}).closest('[data-slot=autocomplete]').querySelector('select option[value]:not([value=""])'))`), mode + ' provider catalog');
    await client.click(providerButton);
    const providerOption = `document.getElementById((${providerButton}).getAttribute('aria-controls'))?.querySelector('[role=option]')`;
    await until(() => client.evaluate(`(${providerButton}).getAttribute('aria-expanded') === 'true' && Boolean(${providerOption})`), mode + ' provider options');
    await client.click(providerOption);
    await client.key('Escape');
    await assertSelectTextFits(client, providerFilter, mode + ' selected provider ' + width);
    await client.click('document.querySelector("button[aria-label=清空提供商筛选]")');
    assert.equal(await client.evaluate(`document.activeElement === (${providerFilter}).querySelector('button')`), true, 'clearing a provider restores trigger focus');
    await client.click('[...document.querySelectorAll("[data-slot=popover-trigger]")].find(el => el.textContent.trim() === "更多筛选")');
    await until(() => client.evaluate('Boolean(document.querySelector("[role=dialog] .select__trigger"))'), mode + ' context-window filter');
    await assertSelectTextFits(client, allPickers, mode + ' expanded pricing filters ' + width);
    const size = await captureSettled(window, path.join(output, `${mode}-compact-pricing-${width}.png`));
    assert.equal(size.width, width, mode + ' captured the requested pricing viewport');
    assert.equal(await client.evaluate('innerWidth'), width, mode + ' capture preserves the pricing viewport');
    await client.key('Escape');
    await until(() => client.evaluate('!document.querySelector("[role=dialog]")'), mode + ' close pricing filters');
  }
  await client.call('Emulation.clearDeviceMetricsOverride');
  assert.equal(client.errors.length, 0, JSON.stringify(client.errors));
  checks.push(mode + '-compact-dashboard-share-pricing-text-wide-narrow');
  checks.push(mode + '-dashboard-navigation-without-platform-billing');
}

async function exerciseNavigation(window, client, mode) {
  const page = window.page;
  page.setDefaultTimeout(8000);
  const nav = page.locator('[data-dashboard-navigation]');
  const current = nav.locator('a[aria-current=page]');
  const more = nav.getByRole('button', { name: '更多', exact: true });
  const agent = page.locator('[aria-label="筛选条件"] .select__trigger');
  const range = page.locator('[data-range-key="last-30-days"]');
  const scroll = 'document.querySelector("[data-dashboard-scroll-container]") ?? window';
  // Click at the visible position without implicitly scrolling the page.
  const clickVisible = async target => {
    await target.waitFor();
    const box = await target.boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  };
  await range.click();
  await agent.click();
  await page.getByRole('option', { name: 'Claude', exact: true }).click();
  await page.keyboard.press('Escape');
  await until(() => client.evaluate('document.querySelector(".dashboard-page")?.getAttribute("aria-busy")==="false"'), 'overview refreshed');

  const settings = nav.getByRole('button', { name: '设置', exact: true });
  const at = top => client.evaluate('((' + scroll + ').scrollTop ?? window.scrollY) === ' + top);
  const go = async name => {
    const direct = nav.getByRole('link', { name, exact: true });
    if (await direct.isVisible()) await clickVisible(direct);
    else {
      await clickVisible(more);
      await clickVisible(page.getByRole('dialog', { name: '主导航' }).getByRole('link', { name, exact: true }));
    }
    await current.filter({ hasText: name }).waitFor();
    await until(async () => await current.count() === 1, mode + ' one active section ' + name);
  };
  const sections = ['用量总览', '会话', '开发任务', '性能分析', '模型价格', '成就'];
  for (const [width, count] of [[899, 6], [520, 6], [480, 4], [375, 3], [320, 2]]) {
    await window.setSize(width, 780);
    await until(async () => await nav.getByRole('link').count() === count, mode + ' progressive navigation at ' + width);
    assert.equal(await settings.isVisible(), true);
    assert.deepEqual(await nav.getByRole('link').allInnerTexts(), sections.slice(0, count));
    assert.equal(await more.isVisible(), count < sections.length);
    const geometry = await nav.evaluate(el => {
      const end = el.querySelector('button[aria-label="设置"]').getBoundingClientRect().left;
      return { overflow: el.scrollWidth > el.clientWidth, clipped: [...el.querySelectorAll('a')].filter(a => {
        const text = document.createRange();
        text.selectNodeContents(a);
        return text.getBoundingClientRect().height > a.clientHeight || a.getBoundingClientRect().right > end;
      }).map(a => a.innerText) };
    });
    assert.deepEqual(geometry, { overflow: false, clipped: [] }, mode + ' labels fit at ' + width);
    assert.equal(await settings.innerText(), '设置');
  }
  // Growing past the shell's padding breakpoint must never hide icons again.
  const icons = nav.locator('a > svg:visible, button[aria-label="设置"] > svg:visible');
  let previousIcons = 0;
  for (const width of [600, 767, 768, 899]) {
    await window.setSize(width, 780);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await more.isVisible(), false, mode + ' labels fit before icons at ' + width);
    const count = await icons.count();
    const total = await nav.getByRole('link').count() + 1;
    assert.ok(count >= previousIcons && (count === 0 || count === total), mode + ' consistent icons at ' + width);
    if (width === 600) assert.equal(count, 0);
    if (width === 899) assert.equal(count, total);
    previousIcons = count;
  }
  assert.ok(await icons.evaluateAll(items => items.every(icon =>
    icon.getAttribute('aria-hidden') === 'true' && icon.getBoundingClientRect().width === 16 && icon.parentElement.innerText.trim())));
  checks.push(mode + '-navigation-icons-before-overflow');
  for (const width of [1120, 375]) {
    await window.setSize(width, 780);
    await until(async () => await more.isVisible() === (width === 375), 'navigation layout settles');
    await client.evaluate('(' + scroll + ').scrollTo(0, 480); true');
    await until(() => client.evaluate('(' + scroll + ').scrollTop === 480 || window.scrollY === 480'), mode + ' scroll overview');
    const box = await nav.boundingBox();
    assert.ok(box.y >= 0 && box.y < 64 && box.width <= width, mode + ' navigation stays visible');
    assert.equal(await current.innerText(), '用量总览');
    if (width === 375) {
      await more.focus();
      await page.keyboard.press('Enter');
      const menu = page.getByRole('dialog', { name: '主导航' });
      await menu.waitFor();
      assert.deepEqual(await menu.getByRole('link').allInnerTexts(), sections.slice(3));
      await captureSettled(window, path.join(output, mode + '-navigation-' + width + '-menu.png'));
      await page.keyboard.press('Escape');
      await until(() => more.evaluate(el => el === document.activeElement && el.getAttribute('aria-expanded') === 'false'), 'navigation restores focus');
    }
    for (const name of ['会话', '模型价格']) {
      await go(name);
      await page.getByRole('heading', { name, exact: true }).waitFor();
      assert.equal(await settings.isVisible(), true);
      assert.equal(await page.getByText('返回用量', { exact: true }).count(), 0);
      if (name === '会话') {
        assert.match(page.url(), /days=30/);
        assert.match(page.url(), /scopeSources=.*claude/);
      }
      await captureSettled(window, path.join(output, mode + '-navigation-' + width + '-' + name + '.png'));
    }
    if (width === 1120) {
      if (mode === 'browser') await page.goBack();
      else await page.keyboard.press(process.platform === 'darwin' ? 'Meta+[' : 'Alt+ArrowLeft');
      await current.filter({ hasText: '会话' }).waitFor();
      assert.match(page.url(), /scopeSources=.*claude/);
    }
    await clickVisible(nav.getByRole('link', { name: '用量总览' }));
    await until(() => client.evaluate('document.querySelector(".dashboard-page")?.getAttribute("aria-busy")==="false" && ((' + scroll + ').scrollTop ?? window.scrollY) === 480'), mode + ' overview restored');
    assert.equal(await range.getAttribute('aria-pressed'), 'true');
    assert.equal(await agent.innerText(), 'Claude');
    await captureSettled(window, path.join(output, mode + '-navigation-' + width + '-overview.png'));
    await clickVisible(current);
    await until(() => at(0), mode + ' repeat click returns to top');
    await captureSettled(window, path.join(output, mode + '-navigation-' + width + '-top.png'));
  }
  await window.setSize(1120, 720);
  await more.waitFor({ state: 'hidden' });
  await client.evaluate('(' + scroll + ').scrollTo(0, 360); true');
  await until(() => at(360), 'scroll before first performance visit');
  await go('性能分析');
  await page.locator('main h1').filter({ hasText: '性能分析' }).waitFor();
  await until(() => at(0), mode + ' new section starts at top');
  await go('会话');
  await page.locator('[data-range-key="last-7-days"]').click();
  await until(() => /days=7(?:&|$)/.test(page.url()), mode + ' set local session range');
  await page.locator('.session-page section[aria-busy="false"] [data-session-depth="0"]').first().waitFor();
  await page.mouse.move(550, 450);
  await page.mouse.wheel(0, 120);
  await until(() => at(120), mode + ' sessions scrolled');
  await go('模型价格');
  await clickVisible(settings);
  await page.locator('[role=dialog] [role=tab]').first().waitFor();
  await page.keyboard.press('Escape');
  await page.locator('[role=dialog]').waitFor({ state: 'hidden' });
  await go('会话');
  await until(() => at(120), mode + ' revisit restores session scroll');
  assert.equal(await page.locator('[data-range-key="last-7-days"]').getAttribute('aria-pressed'), 'true');
  await clickVisible(current);
  await until(() => at(0), 'repeat session click');
  await go('用量总览');
  await until(() => at(360), mode + ' overview restored independently');
  assert.equal(await range.getAttribute('aria-pressed'), 'true');
  if (mode === 'desktop') {
    // The WebView can become hidden between navigation and the first effect.
    const listCalls = () => calls.filter(call => call.path.endsWith('/tud-session-list')).length;
    const before = listCalls();
    await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, value: true }));
    try {
      await go('会话');
      await page.locator('[data-session-count]').waitFor();
      assert.equal(listCalls(), before + 1, 'hidden entry loads the requested page once');
      await page.evaluate(() => {
        window.dispatchEvent(new Event('tud:data-synced'));
        window.dispatchEvent(new Event('focus'));
      });
      await wait(150);
      assert.equal(listCalls(), before + 1, 'hidden refresh events do not trigger new queries');
    } finally {
      await page.evaluate(() => { delete document.hidden; });
    }
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await until(() => listCalls() > before + 1, 'visible session list revalidates');
    checks.push('desktop-hidden-session-entry-and-visible-refresh');
  }
  checks.push(mode + '-navigation-wide-narrow-direct-switch-overview-return', mode + '-navigation-section-filters-scroll-and-settings');
}

async function exerciseDashboardFixes(window, client, mode) {
  const label = text => `document.querySelector('button[aria-label=' + ${JSON.stringify(JSON.stringify(text))} + ']')`;
  const close = async () => { await client.key('Escape'); await until(() => client.evaluate('!document.querySelector("[role=dialog]")'), 'close overlay'); };
  const shot = async name => captureSettled(window, path.join(output, `${mode}-fix-${name}.png`));
  await until(() => client.evaluate('Boolean(document.querySelector("button[aria-label=\\"查看 Cursor 模型明细\\"]"))'), mode + ' dashboard loaded');
  await client.evaluate('window.__dashboardDocumentStart = performance.timeOrigin; window.dispatchEvent(new CustomEvent("tud:open-settings", {detail:{tab:"app"}})); true');
  if (mode === 'desktop') await until(() => client.evaluate('(()=>{const control=document.querySelector("#desktop-open-at-login");return Boolean(control)&&!control.matches(":disabled,[aria-disabled=true],[data-disabled]")&&!control.querySelector(":disabled")})()'), 'settled Desktop preferences');
  if (mode === 'desktop') await client.evaluate('window.dispatchEvent(new CustomEvent("tud:open-settings", {detail:{tab:"appearance"}})); true');
  await until(() => client.evaluate('Boolean(document.querySelector("input[value=international]"))'), mode + ' token preferences');
  if (mode === 'browser') {
    assert.equal(await client.evaluate('document.querySelector("[role=dialog] [role=tablist]")?.getAttribute("aria-orientation")'), 'vertical', 'browser settings use vertical category tabs');
    assert.deepEqual(await client.evaluate('[...document.querySelectorAll("[role=dialog] [role=tablist] [role=tab]")].map(tab => tab.textContent.trim())'), ['常规设置', '订阅', 'Agent 集成', '数据与备份', '关于'], 'browser settings categories keep the fixed order');
    assert.equal(await client.evaluate('[...document.querySelectorAll("[role=dialog] [role=tablist] [role=tab]")].find(tab => tab.getAttribute("aria-selected") === "true")?.textContent.trim()'), '常规设置', 'legacy app settings event opens General settings');
  }
  await client.click('document.querySelector("input[value=international]").closest("label")');
  await until(() => client.evaluate('document.querySelector("input[value=international]")?.checked && document.querySelector("main").innerText.includes("1M")'), mode + ' reactive number units');
  assert.equal(await client.evaluate('document.querySelector("[data-model-token-share]").innerText.includes("1M Token")'), true, 'model share follows international Token preference');
  assert.equal(await client.evaluate('performance.timeOrigin === window.__dashboardDocumentStart && Boolean(document.querySelector("[role=dialog]"))'), true, 'unit changes preserve the document and settings');
  await shot('units-settings-retained');
  await client.click('document.querySelector("input[value=localized]").closest("label")');
  if (mode === 'browser') {
    await until(() => client.evaluate('document.querySelector("input[value=localized]")?.checked'), 'browser localized number units');
    await client.evaluate('window.dispatchEvent(new CustomEvent("tud:open-settings", {detail:{tab:"sync"}})); true');
    await until(() => client.evaluate('[...document.querySelectorAll("[role=dialog] [role=tablist] [role=tab]")].some(tab => tab.textContent.trim() === "数据与备份" && tab.getAttribute("aria-selected") === "true")'), 'browser legacy sync settings event');
    assert.equal(await client.evaluate('(()=>{const tab=[...document.querySelectorAll("[role=dialog] [role=tablist] [role=tab]")].find(item=>item.getAttribute("aria-selected")==="true"),panel=document.getElementById(tab?.getAttribute("aria-controls"));return Boolean(panel?.querySelector("input[type=file]")&&!panel.querySelector("input[name=token-unit-mode]"))})()'), true, 'Data and backup contains import controls without token unit settings');
    await client.click('[...document.querySelectorAll("[role=dialog] [role=tablist] [role=tab]")].find(tab => tab.textContent.trim() === "Agent 集成")');
    await until(() => client.evaluate('[...document.querySelectorAll("[role=dialog] [role=tablist] [role=tab]")].some(tab => tab.textContent.trim() === "Agent 集成" && tab.getAttribute("aria-selected") === "true")'), 'browser Agent integration tab');
    assert.equal(await client.evaluate('(()=>{const tab=[...document.querySelectorAll("[role=dialog] [role=tablist] [role=tab]")].find(item=>item.getAttribute("aria-selected")==="true"),panel=document.getElementById(tab?.getAttribute("aria-controls"));return Boolean(panel?.querySelector("[data-agent-settings]"))})()'), true, 'Agent integration tab renders its settings panel');
    await client.key('End');
    await until(() => client.evaluate('[...document.querySelectorAll("[role=dialog] [role=tablist] [role=tab]")].some(tab => tab.textContent.trim() === "关于" && tab.getAttribute("aria-selected") === "true")'), 'browser End selects About');
    await client.key('Home');
    await until(() => client.evaluate('[...document.querySelectorAll("[role=dialog] [role=tablist] [role=tab]")].some(tab => tab.textContent.trim() === "常规设置" && tab.getAttribute("aria-selected") === "true")'), 'browser Home selects General settings');
  }
  await close();
  await until(() => client.evaluate('document.querySelector("[data-model-token-share]").innerText.includes("100万 Token")'), mode + ' model share follows localized Token preference');
  const cursor = label('查看 Cursor 模型明细');
  await client.evaluate(`(${cursor}).focus(); true`);
  await client.key('Enter');
  await until(() => client.evaluate('document.querySelector("[role=dialog]")?.innerText.includes("tiny-reported-model")'), mode + ' keyboard model details');
  assert.equal(await client.evaluate('document.querySelector("[role=dialog]").innerText.includes("<$0.01")'), true, 'subcent amounts survive the real Core to UI path');
  assert.equal(await client.evaluate('document.querySelector("[role=dialog]").innerText.includes("$715.06")'), true);
  await shot('models-subcent-keyboard');
  const bounds = await client.evaluate('(()=>{const d=document.querySelector("[role=dialog]"),r=d.getBoundingClientRect(),p=d.parentElement.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,bottom:r.bottom,surfaceBottom:p.bottom,scrollable:d.scrollHeight>d.clientHeight}})()');
  assert.ok(bounds.bottom <= bounds.surfaceBottom + 1, 'dialog content fits inside the visible surface');
  assert.ok(bounds.scrollable, 'long model lists scroll inside the surface');
  await client.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: bounds.x, y: bounds.y, deltaX: 0, deltaY: 1000 });
  await until(() => client.evaluate('document.querySelector("[role=dialog]").scrollTop > 0'), mode + ' model list scroll');
  await shot('models-scrolled');
  await close();
  await until(() => client.evaluate(`document.activeElement === (${cursor})`), mode + ' focus returns to the row');
  await client.click(label('项目分布说明'));
  await until(() => client.evaluate('document.querySelector("[role=dialog]")?.innerText.includes("按工作目录")'), mode + ' clickable project explanation');
  await shot('project-help');
  await close();
  for (const title of ['Agent 分布指标', '模型分布指标']) {
    await client.click(`[...document.querySelectorAll('[role=tablist][aria-label="${title}"] [role=tab]')].find(el=>el.textContent.trim()==='费用')`);
  }
  const agentCard = `(${label('隐藏 Cursor')}).closest('.card')`;
  assert.equal(await client.evaluate(`(${agentCard}).querySelector('strong').textContent.startsWith('$715.')`), true, 'chart center retains cents');
  await shot('currency');
  await client.click(label('隐藏 Cursor'));
  await until(() => client.evaluate('document.body.innerText.includes("显示项合计")'), mode + ' filtered denominator label');
  await shot('visible-total');
  await client.click('[...document.querySelectorAll("button")].find(el=>el.textContent.trim()==="恢复全部")');
  assert.equal(await client.evaluate('document.body.innerText.includes("显示项合计")'), false);
  await exerciseModelTokenShare(window, client, mode);
  if (mode === 'browser') {
    await client.click(label('热力图来源：全部 Agent'));
    await until(() => client.evaluate('Boolean(document.querySelector("[role=dialog] [role=listbox]"))'), 'heatmap sources');
    await client.click('[...document.querySelectorAll("[role=dialog] button")].find(el=>el.textContent.trim()==="清空")');
    await shot('heatmap-none');
    await client.click('[...document.querySelectorAll("[role=dialog] button")].find(el=>el.textContent.trim()==="全部")');
    await close();
  }
  for (const width of [1120, 375]) {
    await client.call('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await client.evaluate('window.scrollTo(0,0); document.querySelector("[data-dashboard-scroll-container]")?.scrollTo(0,0); true');
    await wait(200);
    assert.equal(await client.evaluate('document.documentElement.scrollWidth<=innerWidth'), true, mode + ' no horizontal overflow');
    const values = await client.evaluate('[...document.querySelectorAll("[aria-label^=\\"预估费用 $\\"], [aria-label^=\\"总 Token \\"], [aria-label^=\\"输入 Token \\"], [aria-label^=\\"输出 Token \\" ]")].filter(el=>el.getClientRects().length).map(el=>({text:el.textContent, fits:el.scrollWidth<=el.clientWidth+1}))');
    assert.ok(values.length >= 4 && values.every(value => value.fits), mode + ' complete primary values: ' + JSON.stringify(values));
    assert.equal(await client.evaluate(`Boolean(document.querySelector('[aria-label="总 Token 1,003,520"]'))`), true,
      mode + ' overview must count the same fixture buckets as the cost report');
    assert.equal(await client.evaluate(`document.querySelector('[aria-label="用量变化"]')?.innerText.includes('>99.9%')`), true,
      mode + ' source share cannot reach 100% while another source has usage');
    await shot('overview-' + width);
    await client.click('document.querySelector("button[aria-label*=recognizable-ending]")');
    await until(() => client.evaluate('document.querySelector("[role=dialog]")?.innerText.includes("recognizable-ending")'), mode + ' full long project');
    assert.equal(await client.evaluate('(()=>{const heading=document.querySelector("[role=dialog] h2");return heading.scrollWidth<=heading.clientWidth+1})()'), true, 'full name wraps inside the panel');
    await shot('project-details-' + width);
    await close();
  }
  await client.call('Emulation.clearDeviceMetricsOverride');
  assert.equal(client.errors.length, 0, JSON.stringify(client.errors));
  await exerciseNavigation(window, client, mode);
  checks.push(mode + '-units-without-reload', mode + '-raw-subcent-and-chart-precision', mode + '-model-details-keyboard-focus', mode + '-project-help-and-long-name', mode + '-visible-denominator-restore', mode + '-complete-values-wide-narrow');
}

async function exerciseModelTokenShare(window, client, mode) {
  const card = 'document.querySelector("[data-model-token-share]")';
  const button = name => `(${card}).querySelector('button[aria-label=' + ${JSON.stringify(JSON.stringify(name))} + ']')`;
  const metric = name => `[...(${card}).querySelectorAll('[role=tab]')].find(el=>el.textContent.trim()===${JSON.stringify(name)})`;
  const shot = async name => {
    await client.evaluate(`(${card}).scrollIntoView({block:'center'}); true`);
    await captureSettled(window, path.join(output, `${mode}-model-share-${name}.png`));
  };
  const modelKeys = () => client.evaluate(`[...(${card}).querySelectorAll('[data-model-share-item]')].map(el=>el.dataset.modelShareItem)`);
  assert.equal(await client.evaluate(`(${card}).querySelectorAll('[data-model-share-item]').length`), 6, 'Top5 plus Other');
  assert.equal(await client.evaluate(`Boolean(document.querySelector('button[aria-label="隐藏 Cursor"]').closest('.card').querySelector('.recharts-pie')) && !(${card}).querySelector('.recharts-pie')`), true, 'Agent retains its original donut');
  assert.equal((await modelKeys())[1], 'model:free-model-0', 'cost view is ranked by cost');
  await client.click(metric('Token'));
  await until(async () => (await modelKeys())[1] === 'model:tiny-reported-model', mode + ' Token ranking');
  assert.equal(await client.evaluate(`(${card}).innerText.includes('其他（3 个模型）') && (${card}).innerText.includes('查看全部（8）')`), true, 'complete model count and grouped remainder');
  assert.equal(await client.evaluate(`(()=>{const buttons=[...(${card}).querySelectorAll('.model-share-row')];return buttons.every(button=>{const description=(button.getAttribute('aria-describedby')??'').split(' ').map(id=>document.getElementById(id)?.textContent??'').join(' ');return description.includes('%')&&description.includes('Token')&&description.includes('$')})})()`), true, 'each model and Other exposes share and amounts through accessible descriptions');
  const accessibility = await client.call('Accessibility.getFullAXTree');
  for (const name of ['隐藏 model-a', '查看其他 3 个模型']) {
    const node = accessibility.nodes.find(node => node.role?.value === 'button' && node.name?.value === name);
    assert.ok(node?.description?.value?.includes('%') && node.description.value.includes('Token') && node.description.value.includes('$'), 'renderer accessibility tree includes model values: ' + name);
  }
  await client.click(button('隐藏 model-a'));
  await until(() => client.evaluate(`(${card}).querySelector('[data-model-share-total]').textContent==='3,520'`), mode + ' visible model denominator');
  assert.equal(await client.evaluate(`(${card}).innerText.includes('28.4%') && !(${card}).querySelector('[data-model-share-band="model:model-a"]')`), true, 'shares and ribbon exclude hidden model');
  await client.click(metric('费用'));
  assert.equal(await client.evaluate(`(${button('显示 model-a')})?.getAttribute('aria-pressed')`), 'false', 'metric changes preserve hidden model');
  await client.click(`[...(${card}).querySelectorAll('button')].find(el=>el.textContent.trim()==='恢复全部')`);
  await client.click(metric('Token'));
  const other = button('查看其他 3 个模型');
  await client.evaluate(`(${other}).focus(); true`);
  await client.key('Enter');
  await until(() => client.evaluate('Boolean(document.querySelector("[role=dialog]"))'), mode + ' keyboard Other opens all models');
  assert.equal(await client.evaluate('document.querySelectorAll("[role=dialog] button[aria-pressed]").length'), 8, 'complete list retains all models');
  await client.evaluate('document.querySelector("[role=dialog] button[aria-label=\\"隐藏 model-a\\"]").focus(); true');
  await until(() => client.evaluate('document.querySelector("[role=tooltip]")?.innerText.includes("缓存写入")'), mode + ' classification detail on keyboard focus');
  const details = await client.evaluate('document.querySelector("[role=tooltip]").innerText');
  for (const value of ['输入（未缓存）', '65万', '缓存读取', '20万', '缓存写入', '3万', '输出', '10万', '推理', '2万']) assert.ok(details.includes(value), 'retained classification ' + value + ': ' + details);
  await captureSettled(window, path.join(output, `${mode}-model-share-classifications.png`));
  await client.key('Escape');
  await until(() => client.evaluate('!document.querySelector("[role=tooltip]")'), 'tooltip closes before model dialog');
  await client.key('Escape');
  await until(() => client.evaluate(`!document.querySelector('[role=dialog]') && document.activeElement===(${other})`), mode + ' Other restores focus');
  await client.key('Tab');
  for (const width of [1120, 375, 320]) {
    await client.call('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(() => client.evaluate(`(()=>{const body=(${card}).querySelector('.model-share-body');return body.getBoundingClientRect().width>0})()`), 'model layout measured');
    await shot(width);
    assert.equal(await client.evaluate(`(()=>{const root=(${card});return root.scrollWidth<=root.clientWidth+1 && [...root.querySelectorAll('.model-share-name,.model-share-meta')].every(el=>el.scrollWidth<=el.clientWidth+1)})()`), true, 'full long names and model numbers fit ' + width);
    assert.equal(await client.evaluate(`(()=>{const root=(${card}),style=getComputedStyle(root),narrow=root.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight)<420;return (getComputedStyle(root.querySelector('[data-model-share-canvas]')).display==='none')===narrow})()`), true, 'ribbon fallback follows the card width');
  }
  await client.call('Emulation.clearDeviceMetricsOverride');
  for (const width of [410, 430]) {
    await client.evaluate(`(${card}).style.boxSizing='content-box'; (${card}).style.inlineSize='${width}px'; true`);
    await until(() => client.evaluate(`getComputedStyle((${card}).querySelector('[data-model-share-canvas]')).display${width < 420 ? '===' : '!=='}'none'`), mode + ' independent card breakpoint ' + width);
  }
  await client.evaluate(`(${card}).style.removeProperty('inline-size'); (${card}).style.removeProperty('box-sizing'); true`);
  for (const [locale, title] of [['en', 'Model distribution'], ['ja', 'モデル別の内訳'], ['ko', '모델 분포'], ['zh-CN', '模型分布']]) {
    if (mode === 'browser') await client.evaluate(`localStorage.setItem('quotern.locale.preference',${JSON.stringify(locale)}); window.dispatchEvent(new StorageEvent('storage',{key:'quotern.locale.preference'})); true`);
    else window.webContents.send('locale:changed', { preference: locale, resolved: locale, systemLocale: 'zh-CN' });
    await until(() => client.evaluate(`(${card}).innerText.includes(${JSON.stringify(title)})`), mode + ' translated model share ' + locale);
    assert.equal(await client.evaluate(`(${card}).innerText.includes('usage.modelShare.')`), false, 'Other labels are translated');
  }
  await client.evaluate('document.documentElement.classList.remove("light"); document.documentElement.classList.add("dark"); document.documentElement.dataset.theme="dark"; true');
  await shot('dark');
  await client.evaluate('document.documentElement.classList.remove("dark"); document.documentElement.classList.add("light"); document.documentElement.dataset.theme="light"; true');
  checks.push(mode + '-model-share-ranking-grouping-hide-restore-full-list-classifications-keyboard-units-responsive-themes-languages');
}

async function exerciseHeatmapSources(window, client, mode) {
  const trigger = 'document.querySelector(\'button[aria-label^="热力图来源："]\')';
  const dialog = 'document.querySelector("[role=dialog]")';
  const options = selector => `[...${dialog}.querySelectorAll(${JSON.stringify(selector)})]`;
  const action = label => `${options('button')}.find(el => el.textContent.trim() === ${JSON.stringify(label)})`;
  const topFilter = 'document.querySelector(\'[aria-label="筛选条件"] .select__trigger\')';
  const dayLabel = 'document.querySelector(\'[data-day="2026-10-25"]\')?.getAttribute("aria-label")';
  const open = async () => {
    await client.click(trigger);
    await until(() => client.evaluate(`Boolean(${dialog}?.querySelector('[role=option]'))`), mode + ' heatmap source options are visible');
  };
  const close = async () => {
    await client.key('Escape');
    await until(() => client.evaluate(`!${dialog} && document.activeElement === ${trigger}`), mode + ' heatmap source menu restores focus');
  };
  const chooseAll = async () => {
    await client.click(action('全部'));
    await close();
  };
  const clear = async () => {
    await client.evaluate(`(${action('清空')}).focus(); true`);
    await client.key('Enter');
    await until(() => client.evaluate(`${dialog} && !${dialog}.querySelector('[role=option][aria-selected=true]')`), mode + ' clear deselects every source and keeps the menu open');
    await close();
    assert.equal(await client.evaluate(`document.body.innerText.includes('请至少选择一个 Agent')`), true, mode + ' empty source selection');
  };

  await client.call('Emulation.setDeviceMetricsOverride', { width: 1120, height: 900, deviceScaleFactor: 1, mobile: false });
  assert.equal(await client.evaluate(`${trigger}?.innerText.trim()`), '全部 Agent', mode + ' heatmap trigger only shows the selection');
  const allUsage = await client.evaluate(dayLabel);
  const topSelection = await client.evaluate(`${topFilter}.textContent.trim()`);
  await open();
  const heading = await client.evaluate(`(() => {
    const el = ${dialog}.querySelector('h2');
    return { text: el?.textContent, width: el?.getBoundingClientRect().width };
  })()`);
  assert.equal(heading.text, '热力图来源', 'heatmap source menu retains its accessible title');
  assert.ok(heading.width <= 1, 'heatmap source heading is visually hidden');
  assert.equal(await client.evaluate(`${dialog}.innerText.includes('仅影响热力图')`), false, 'heatmap source explanation is removed');
  await captureSettled(window, path.join(output, `${mode}-heatmap-sources.png`));
  await client.click(`${options('[role=option] button')}.find(el => el.textContent.trim() === 'Cursor')`);
  await until(() => client.evaluate(`${trigger}.innerText.trim() === 'Claude' && (${dayLabel}) === '2026-10-25，10 Token'`), mode + ' single heatmap source updates the daily total');
  await clear();
  assert.equal(await client.evaluate(`${topFilter}.textContent.trim()`), topSelection, mode + ' local selection leaves the global filter intact');
  assert.equal(await client.evaluate(`Boolean(document.querySelector('[data-heatmap-footer] a[href*=achievements]'))`), true, 'empty source selection preserves achievement navigation');
  await open();
  await chooseAll();
  assert.equal(await client.evaluate(dayLabel), allUsage, mode + ' all heatmap sources restore the daily total');

  if (mode === 'desktop') {
    await client.click(topFilter);
    await client.click(`[...document.querySelectorAll('[role=listbox] [role=option]')].find(el => el.textContent.trim() === 'Cursor')`);
    await client.key('Escape');
    await until(() => client.evaluate(`${topFilter}.textContent.trim() === 'Cursor' && Boolean(${dayLabel}) && (${dayLabel}) !== ${JSON.stringify(allUsage)}`), 'global Cursor selection narrows the heatmap data');
    const cursorUsage = await client.evaluate(dayLabel);
    await open();
    assert.deepEqual(await client.evaluate(`${options('[role=option]')}.map(el => el.textContent.trim())`), ['Cursor'], 'heatmap options respect the current global Agent filter');
    await clear();
    assert.equal(await client.evaluate(`${topFilter}.textContent.trim()`), 'Cursor', 'local Clear preserves the global Cursor selection');
    await open();
    await chooseAll();
    assert.equal(await client.evaluate(dayLabel), cursorUsage, 'local All restores the globally filtered total');
    await client.click('document.querySelector(\'button[aria-label="清空 Agent 筛选"]\')');
    await until(() => client.evaluate(`(${dayLabel}) === ${JSON.stringify(allUsage)}`), 'clearing the global filter restores both sources');

    await client.call('Emulation.setDeviceMetricsOverride', { width: 320, height: 900, deviceScaleFactor: 1, mobile: false });
    await open();
    const bounds = await client.evaluate(`(() => { const {left, right} = ${dialog}.getBoundingClientRect(); return {left, right}; })()`);
    assert.ok(bounds.left >= 0 && bounds.right <= 320, 'desktop heatmap source menu fits the narrow viewport');
    await captureSettled(window, path.join(output, 'desktop-heatmap-sources-320.png'));
    await close();
    checks.push('desktop-heatmap-source-filter-composes-with-global-filter');
  }
  checks.push(mode + '-heatmap-source-labels-clear-all-keyboard-focus');
}

async function exerciseHeatmapLegend(window, client, mode) {
  const legend = 'document.querySelector("[data-heatmap-legend]")';
  await until(() => client.evaluate('Boolean(document.querySelector("button[aria-label=\\"查看 Cursor 模型明细\\"]"))'), mode + ' dashboard ready');
  assert.equal(await client.evaluate(`(${legend})?.innerText.replace(/\\s+/g, '')`), '少多', mode + ' legend only shows the scale labels');
  assert.equal(await client.evaluate(`Boolean((${legend}).querySelector('button'))`), false, mode + ' legend has no help trigger');
  assert.equal(await client.evaluate(`(${legend}).querySelector('[aria-hidden="true"]').childElementCount`), 5, mode + ' legend retains five color swatches');
  await until(() => client.evaluate(`Boolean((${legend}).parentElement.querySelector('a[href*=achievements]'))`), mode + ' achievement snapshot ready');
  for (const width of [1120, 375, 320]) {
    await client.call('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await client.evaluate(`(${legend}).scrollIntoView({block:'center'}); true`);
    await wait(150);
    const geometry = await client.evaluate(`(()=>{const el=(${legend}),r=el.getBoundingClientRect(),footer=el.parentElement,link=footer.querySelector('a[href*=achievements]'),a=link?.getBoundingClientRect();return {left:r.left,right:r.right,overflow:el.scrollWidth>el.clientWidth+1,font:getComputedStyle(el).fontSize,aligned:a&&Math.abs(a.top+a.height/2-r.top-r.height/2)<2,link:!!link}})()`);
    assert.ok(geometry.left >= 0 && geometry.right <= width && !geometry.overflow, mode + ' readable legend at ' + width + ': ' + JSON.stringify(geometry));
    assert.equal(geometry.font, '12px');
    assert.equal(geometry.link, true, 'achievement navigation remains available');
    if (width === 1120) assert.equal(geometry.aligned, true, 'achievement and legend share a baseline');
    await captureSettled(window, path.join(output, `${mode}-heatmap-${width}.png`));
    if (width === 1120) {
      const clip = await client.evaluate(`(()=>{const r=(${legend}).parentElement.parentElement.getBoundingClientRect();return {x:Math.floor(r.left),y:Math.floor(r.top),width:Math.ceil(r.width),height:Math.ceil(r.height)}})()`);
      await writeFile(path.join(output, `${mode}-heatmap-preview.png`), (await window.webContents.capturePage(clip)).toPNG());
    }
  }
  await exerciseHeatmapSources(window, client, mode);
  for (const [locale, scale] of [['en', 'LessMore'], ['ja', '少多'], ['ko', '적음많음'], ['zh-CN', '少多']]) {
    if (mode === 'browser') await client.evaluate(`localStorage.setItem('quotern.locale.preference',${JSON.stringify(locale)}); window.dispatchEvent(new StorageEvent('storage',{key:'quotern.locale.preference'})); true`);
    else window.webContents.send('locale:changed', { preference: locale, resolved: locale, systemLocale: 'zh-CN' });
    await until(() => client.evaluate(`document.documentElement.lang === ${JSON.stringify(locale)} && (${legend}).innerText.replace(/\\s+/g, '') === ${JSON.stringify(scale)}`), mode + ' translated scale ' + locale);
  }
  await client.call('Emulation.clearDeviceMetricsOverride');
  await client.evaluate(`document.documentElement.classList.remove('light'); document.documentElement.classList.add('dark'); document.documentElement.dataset.theme='dark'; (${legend}).scrollIntoView({block:'center'}); true`);
  await captureSettled(window, path.join(output, `${mode}-heatmap-dark.png`));
  assert.equal(client.errors.length, 0, JSON.stringify(client.errors));
  checks.push(mode + '-heatmap-scale-swatches-achievements-wide-narrow-themes-locales');
}

async function exerciseHelpHover(window, client, mode) {
  const help = label => `document.querySelector('button[aria-label=${JSON.stringify(label)}]')`;
  const popup = 'document.querySelector("[role=dialog]")';
  const hover = async expression => {
    await client.evaluate(`(${expression}).scrollIntoView({block:'center'}); true`);
    await client.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    const point = await client.evaluate(`(()=>{const r=(${expression}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    // A real pointer crosses the page before entering a new trigger. This also
    // restores pointer modality after Escape before the pointerenter event fires.
    if (expression !== popup) await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5, button: 'none', buttons: 0, pointerType: 'mouse' });
    await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point, button: 'none', buttons: 0, pointerType: 'mouse' });
  };
  await until(() => client.evaluate(`Boolean(${help('总 Token 构成说明')})`), mode + ' overview ready');
  for (const [width, theme] of [[1120, 'light'], [375, 'light'], [1120, 'dark']]) {
    await client.call('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await client.evaluate(`document.documentElement.classList.remove('light','dark');document.documentElement.classList.add('${theme}');document.documentElement.dataset.theme='${theme}';true`);
    await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
    const focusedBefore = await client.evaluate('document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName');
    await hover(help('总 Token 构成说明'));
    await until(() => client.evaluate(`${popup}?.innerText.includes('统计依据')`), mode + ' hovering shows complete token help');
    const plainHelp = await client.evaluate(`(()=>{const el=${popup},s=getComputedStyle(el),body=el.querySelector('.help-popup__content');return {heading:!!el.querySelector('h2'),name:el.getAttribute('aria-label'),background:s.backgroundColor,color:getComputedStyle(body).color,fontSize:getComputedStyle(body).fontSize,muted:getComputedStyle(el.querySelector('.text-muted')).color}})()`);
    assert.equal(plainHelp.heading, false, 'repeated token heading is omitted');
    assert.equal(plainHelp.name, '总 Token 构成', 'titleless help retains its accessible name');
    assert.equal(plainHelp.background, 'rgb(36, 36, 36)');
    assert.equal(plainHelp.color, 'rgb(255, 255, 255)');
    assert.equal(plainHelp.fontSize, '14px');
    assert.equal(plainHelp.muted, 'rgba(255, 255, 255, 0.8)', 'nested muted text stays readable on the dark surface');
    assert.equal(await client.evaluate('document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName'), focusedBefore, 'hover never moves keyboard focus');
    const bounds = await client.evaluate(`(()=>{const r=${popup}.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom}})()`);
    assert.ok(bounds.left >= 0 && bounds.right <= width && bounds.top >= 0 && bounds.bottom <= 900, 'rich help fits the viewport');
    await hover(popup);
    await wait(350);
    assert.equal(await client.evaluate(`Boolean(${popup})`), true, 'pointer can move into rich help');
    await captureSettled(window, path.join(output, `${mode}-help-${theme}-${width}.png`));
    await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
    await until(() => client.evaluate(`!${popup}`), 'leaving rich help closes it');
  }
  await hover(help('任务执行时长说明'));
  await until(() => client.evaluate(`${popup}?.innerText.includes('估算')`), 'session help opens on hover');
  assert.equal(await client.evaluate(`Boolean(${popup}?.querySelector('h2'))`), false, 'session help goes directly to the explanation');
  await captureSettled(window, path.join(output, `${mode}-session-help.png`));
  await client.key('Escape');
  await until(() => client.evaluate(`!${popup}`), 'Escape dismisses hover help');
  await hover(help('预估费用说明'));
  await until(() => client.evaluate(`Boolean(${popup}?.querySelector('a[href*="pricing"]'))`), 'hover retains the pricing link');
  assert.equal(await client.evaluate(`${popup}?.querySelector('h2')?.textContent`), '预估金额并非实际账单', 'informative cost warning is retained');
  await client.key('Escape');
  await until(() => client.evaluate(`!${popup}`), 'cost help closes');
  await hover(help('缓存命中率说明'));
  await until(() => client.evaluate(`${popup}?.querySelector('h2')?.textContent === '缓存命中率'`), 'input token help retains its formula heading');
  await client.key('Escape');
  await until(() => client.evaluate(`!${popup}`), 'cache formula help closes');
  await hover(help('同步数据'));
  await until(() => client.evaluate('Boolean(document.querySelector(".app-tooltip"))'), 'short tooltip opens');
  const skin = await client.evaluate('(()=>{const el=document.querySelector(".app-tooltip"),s=getComputedStyle(el);return {background:s.backgroundColor,color:s.color,arrow:!!el.querySelector("[data-slot=tooltip-arrow]")}})()');
  assert.equal(skin.background, 'rgb(36, 36, 36)');
  assert.equal(skin.color, 'rgb(255, 255, 255)');
  assert.equal(skin.arrow, true);
  await captureSettled(window, path.join(output, `${mode}-short-tooltip.png`));
  await client.key('Escape');
  assert.equal(client.errors.length, 0, JSON.stringify(client.errors));
  checks.push(mode + '-rich-help-hover-complete-transfer-dismiss-focus-viewport-themes-short-tooltip');
}

// The Core fixture serves a fixed week. Use that same calendar in both renderers.
async function setDashboardClock(window) {
  if (!dashboardOnly && !heatmapOnly && !helpOnly) return;
  await window.loadURL('about:blank');
  await window.page.clock.setFixedTime(new Date(referenceTime));
}

async function main() {
  await mkdir(output, { recursive: true });
  server = createServer(async (req, res) => {
    if (req.url.startsWith('/functions/')) { const result = await api(req.url, { method: req.method }); res.writeHead(result.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(result.body)); return; }
    const root = path.join(workspace, 'packages/dashboard/dist');
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const file = path.resolve(root, ['/', '/dashboard', '/sessions', '/pricing'].includes(pathname) ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, ''));
    if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
    try { const body = await readFile(file); res.writeHead(200, { 'Content-Type': ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' })[path.extname(file)] ?? 'application/octet-stream' }).end(body); } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = new BrowserWindow({ width: 1120, height: 900, show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } }); windows.push(browser);
  await setDashboardClock(browser);
  await browser.loadURL(`http://127.0.0.1:${server.address().port}/${dashboardOnly ? '' : heatmapOnly || helpOnly ? 'dashboard' : 'sessions?page=4'}`);
  const browserClient = await connect(browser);
  if (helpOnly) await exerciseHelpHover(browser, browserClient, 'browser');
  else if (heatmapOnly) await exerciseHeatmapLegend(browser, browserClient, 'browser');
  else if (dashboardOnly) await exerciseDashboardFixes(browser, browserClient, 'browser');
  else { await exercise(browser, browserClient, 'browser'); await exerciseCompactFilters(browser, browserClient, 'browser'); }
  browser.destroy();
  calls.length = 0;
  ipcMain.handle('locale:get', () => ({ preference: 'zh-CN', resolved: 'zh-CN', systemLocale: 'zh-CN' }));
  ipcMain.handle('theme:get', () => ({ mode: 'light', resolved: 'light' }));
  registerAppearanceFixture();
  ipcMain.handle('auto-update:get-state', () => ({ status: 'unsupported', currentVersion: 'fixture' }));
  ipcMain.handle('autostart:get', () => false);
  ipcMain.handle('autostart:get-hidden', () => false);
  ipcMain.handle('dashboard-range:get', () => 'last-7-days');
  ipcMain.handle('dashboard-range:set', (_event, value) => value);
  ipcMain.handle('dsh-pet:navigation-get', () => null);
  ipcMain.handle('dsh-pet:navigation-ack', () => {});
  ipcMain.handle('quota:navigation:get', () => null);
  ipcMain.handle('notifications:navigation-get', () => null);
  ipcMain.handle('tud:api-request', (_event, route, init) => api(route, init));
  ipcMain.handle('quota:get', () => ({ providers: [], preferences: DEFAULT_QUOTA_PREFERENCES, notice: null }));
  ipcMain.handle('share-backgrounds:request', (_event, request) => { assert.deepEqual(request, { operation: 'legacy' }); return []; });
  const window = new BrowserWindow({ width: 1120, height: 900, show: false, desktop: true, webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false } }); windows.push(window);
  await setDashboardClock(window);
  await window.loadFile(path.join(desktop, 'out/renderer/index.html'), { hash: dashboardOnly ? '/' : heatmapOnly || helpOnly ? '/dashboard' : '/sessions?page=4' });
  const desktopClient = await connect(window);
  if (helpOnly) await exerciseHelpHover(window, desktopClient, 'desktop');
  else if (heatmapOnly) await exerciseHeatmapLegend(window, desktopClient, 'desktop');
  else if (dashboardOnly) await exerciseDashboardFixes(window, desktopClient, 'desktop');
  else { await exercise(window, desktopClient, 'desktop'); await exerciseCompactFilters(window, desktopClient, 'desktop'); }
  await writeFile(path.join(output, 'result.json'), JSON.stringify({ ok: true, checks }, null, 2));
  console.log(JSON.stringify({ ok: true, checks, output }));
}
const deadline = setTimeout(() => { console.error('Session and compact-filter acceptance exceeded 180 seconds'); app.exit(2); }, 180_000);
void app.whenReady().then(main).catch(async error => {
  console.error(error); await mkdir(output, { recursive: true }); await writeFile(path.join(output, 'failure.txt'), String(error.stack ?? error));
  for (let index = 0; index < clients.length; index++) try { await writeFile(path.join(output, `failure-${index}.txt`), await clients[index].evaluate('document.body.innerText')); } catch {}
  process.exitCode = 1;
}).finally(async () => { for (const client of clients) client.close(); for (const window of windows) if (!window.isDestroyed()) window.destroy(); if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); clearTimeout(deadline); app.exit(process.exitCode ?? 0); });
