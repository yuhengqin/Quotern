// 在登录的 Windows 桌面上验收正式构建、WebView2 和真实 sidecar。
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { launchProbe, wait } from './desktop-cdp.mjs';
import { prepareQuotaCliFixture } from './tauri-quota-fixture.mjs';
import { seedWebview, sessions } from './webview-fixture.mjs';
import { measureForeground, observeDashboard } from './webview-metrics.mjs';

assert.equal(process.platform, 'win32', 'Run on the Windows desktop');
const executable = resolve(process.argv[2] || 'apps/desktop/src-tauri/target/release/Quotern.exe');
await access(executable);
const output = resolve('.quotern-dev');
await mkdir(output, { recursive: true });
const root = await mkdtemp(join(output, 'webview-planning-'));
console.log(root);
const probe = await launchProbe(executable, root, { webview2: true, prepare: async env => {
  await seedWebview(root, { claude: true });
  const reset = new Date(Date.now() + 3 * 3_600_000).getUTCHours();
  await prepareQuotaCliFixture(root, env, {
    account: { email: 'planning@example.invalid', orgId: 'fixture' },
    usage: 'Current session: 37% used · resets ' + (reset % 12 || 12) + (reset < 12 ? 'am' : 'pm') + ' (UTC)',
  });
  env.TUD_PRICING_URL = 'http://127.0.0.1:1/prices';
} });

const summary = { host: probe.child.pid };
try {
  const client = await probe.connect(p => p.url.includes('tauri.localhost') && !p.url.includes('view='),
    { waitForActionability: true, timeoutMs: 30_000 });
  const { evaluate, click } = client;
  const until = async (condition, label, timeout = 20_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await evaluate('Boolean(' + condition + ')')) return;
      await wait(100);
    }
    throw Error('Timed out: ' + label);
  };
  const text = value => 'document.body.innerText.includes(' + JSON.stringify(value) + ')';
  const button = value => `[...document.querySelectorAll('button')].find(el => el.textContent.trim() === ${JSON.stringify(value)})`;
  const route = path => evaluate('location.hash = ' + JSON.stringify(path));
  const snapshot = async name => {
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), true);
    await client.screenshot(join(root, name + '.png'));
  };
  await until('window.tud?.api && document.querySelector("#root")?.childElementCount', 'dashboard');
  await evaluate('window.tud.setLocalePreference("zh-CN")');
  await until(`document.querySelector('button[aria-label="设置"]')`, 'settings');
  const owner = JSON.parse(await readFile(join(root, 'data/tud.pid'), 'utf8'));
  assert.equal(owner.kind, 'desktop');
  assert.notEqual(owner.pid, probe.child.pid);
  summary.sidecar = owner.pid;
  summary.webview = await evaluate('navigator.userAgent');
  const query = '/functions/tud-tasks?days=100&sources=claude';
  const get = path => evaluate(`window.tud.api.request(${JSON.stringify(path)}).then(r => {
    if (r.status !== 200) throw Error('API ' + r.status);
    return r.body.data;
  })`);
  assert.equal((await get('/functions/tud-usage-summary')).totalTokens, 3000000);
  await evaluate(`window.taskRequest = window.tud.api.request('${query}'); true`);
  const start = performance.now();
  await click(`document.querySelector('button[aria-label="设置"]')`);
  await until('document.querySelector("[role=dialog] [role=tab]")', 'open settings');
  summary.settingsMs = Math.round(performance.now() - start);
  await client.key('Escape');
  await until('!document.querySelector("[role=dialog]")', 'close settings');
  summary.taskCount = await evaluate('window.taskRequest.then(r => r.body.data.total)');
  assert.equal(summary.taskCount, sessions);
  assert.equal((await get(query)).tasks.length, 12);
  assert.equal(await evaluate(`window.tud.api.request('/functions/tud-trigger-sync', {method:'POST'}).then(r => r.body.data.ok)`), true);
  console.log('Dashboard ready', summary);
  await wait(800);
  // 每次 CDP 调用的超时比一个轮询周期短，独立等待 WebView 内的测量结果。
  await evaluate(`(() => {
    const observer = (${observeDashboard})();
    (${measureForeground})(observer)
      .then(result => window.pollResult = result, error => window.pollResult = { error: String(error) })
      .finally(() => { window.tud.api.request = observer.request; });
  })()`);
  await until('window.pollResult', 'dashboard sample', 110_000);
  const result = await evaluate('window.pollResult');
  assert.equal(result.error, undefined, result.error);
  Object.assign(summary, result);
  assert.deepEqual(summary.focusDataset, { tokens: 3000000, days: 100, projects: 300 });
  console.log('Poll observed', summary.pollMs);

  await route('/tasks');
  await until('document.querySelectorAll("article label").length >= 2', 'tasks');
  for (const i of [0, 1]) await click(`document.querySelectorAll('article')[${i}].querySelector('label')`);
  await until(text('任务对比'), 'task comparison');
  await click(button('归为一个任务'));
  await client.fill('document.querySelector("form input[required]")', 'WebView review');
  await client.fill('document.querySelector("form input[type=number]")', '2');
  await click(button('保存'));
  await until(text('已保存到本机'), 'saved task');
  // 夹具中同一时刻的任务超过一页，合并后的新 ID 会改变同时间任务的排序。
  await client.fill('document.querySelector("input[name=q]")', 'WebView review');
  await client.key('Enter');
  await until('document.querySelectorAll("article").length === 1', 'task search');
  const merged = `[...document.querySelectorAll('article')].find(el=>el.textContent.includes('WebView review'))`;
  await until(merged, 'merged task');
  await click(merged + '.querySelector("button[aria-expanded]")');
  await until(text('会话时间线'), 'session timeline');
  await snapshot('timeline');
  const review = (await get(query + '&q=WebView')).tasks[0].review;
  assert.equal(review.rework, 2);
  assert.equal(review.members.length, 2);
  await click(merged + '.querySelector("a")');
  await until('document.querySelector("[role=dialog]")', 'session detail');
  await client.key('Escape');
  await until(text('返回开发任务'), 'return link');
  await click(`[...document.querySelectorAll('a')].find(el=>el.textContent.includes('返回开发任务'))`);
  await until(text('会话时间线'), 'timeline restored');
  console.log('Review and session return passed');

  await route('/subscriptions');
  await until(button('填写月费'), 'verified account and allowance window');
  await click(button('填写月费'));
  await client.fill('document.querySelector("form input[type=number]")', '25.50');
  await click(button('保存'));
  await until(text('已保存到本机'), 'saved fee');
  await until(text('月费 $25.5'), 'monthly amount');
  await snapshot('monthly');
  const notes = JSON.parse(await readFile(join(root, 'data/analysis-notes.json'), 'utf8'));
  assert.equal(notes.tasks[0].name, 'WebView review');
  assert.match(Object.keys(notes.monthlyUsd)[0], /^claude:[a-f0-9]{64}$/);
  assert.deepEqual(Object.values(notes.monthlyUsd), [25.5]);
  assert.deepEqual((await get('/functions/tud-analysis-notes')).monthlyUsd, notes.monthlyUsd);
  assert.equal(client.errors.length, 0);
  Object.assign(summary, { members: review.members.length, rework: review.rework, monthlyUsd: 25.5 });
} finally {
  await probe.close();
}
assert.equal(probe.child.exitCode, 0);
for (const file of ['tud.pid', 'tud.heartbeat']) await assert.rejects(access(join(root, 'data', file)), { code: 'ENOENT' });
summary.cleanExit = true;
await writeFile(join(root, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(summary);
