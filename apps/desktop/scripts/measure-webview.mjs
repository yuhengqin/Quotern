// 在独立的 Tauri 调试窗口中加载正式构建的页面。探针只从当前回环服务器提供。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile, access } from 'node:fs/promises';
import { join, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { SUBSCRIPTION_CHANNELS } from '../../../packages/core/dist/quota/shared/subscription-channels.js';
import { syncSessionSource } from '../../../packages/core/dist/session-collector.js';

const desktop = fileURLToPath(new URL('../', import.meta.url));
assert.equal(process.platform, 'darwin', 'This probe requires the macOS debug host and BSD ps');
const renderer = join(desktop, 'out/renderer');
const devUrl = new URL(JSON.parse(await readFile(join(desktop, 'src-tauri/tauri.conf.json'))).build.devUrl);
assert.equal(devUrl.hostname, '127.0.0.1');
const output = resolve(desktop, '../../.quotern-dev');
const host = join(desktop, 'src-tauri/target/debug/Quotern');
await access(host);
await access(join(desktop, 'out/sidecar/quotern-desktop-runtime.cjs'));
const index = await readFile(join(renderer, 'index.html'), 'utf8');
await mkdir(output, { recursive: true });
const root = await mkdtemp(join(output, 'webview-perf-'));
const data = join(root, 'data'), profile = join(root, 'profile');
const origin = devUrl.origin;
const receipt = '/' + randomUUID();
const day = n => {
  const value = new Date(Date.now() - n * 86400000);
  value.setUTCHours(4, 0, 0, 0);
  return value.toISOString();
};
const sessions = 5000;
async function seed() {
  const channels = Object.fromEntries(SUBSCRIPTION_CHANNELS.map(p => [p.id, false]));
  await mkdir(join(profile, 'quota'), { recursive: true });
  await writeFile(join(profile, 'quota/preferences.json'), JSON.stringify({ channels }));
  await mkdir(join(data, 'queue'), { recursive: true });
  await writeFile(join(data, 'config.json'), JSON.stringify({ statsSince: day(102), localCollectSince: day(102),
    dataDir: data, serverPort: 8252, hostname: 'fixture', deviceId: randomUUID(), lastSyncAt: null }));
  const months = new Map();
  for (let d = 1; d <= 100; d++) {
    const hour_start = day(d), month = hour_start.slice(0, 7);
    if (!months.has(month)) months.set(month, []);
    for (let i = 0; i < 300; i++) {
      months.get(month).push(JSON.stringify({ source: 'codex', model: 'gpt-5', project: 'fixture-' + i, hour_start,
        input_tokens: 90, output_tokens: 10, cached_input_tokens: 0, cache_creation_input_tokens: 0,
        reasoning_output_tokens: 0, total_tokens: 100, conversation_count: 1 }));
    }
  }
  for (const [month, lines] of months) await writeFile(join(data, 'queue', month + '.jsonl'), lines.join('\n') + '\n');
  const path = join(root, 'sessions.jsonl');
  await writeFile(path, Array.from({ length: sessions }, (_, i) => JSON.stringify({
    type: 'assistant', sessionId: 'session-' + i, timestamp: day(i % 90 + 1),
    message: { id: 'message-' + i, model: 'claude-sonnet-4', usage: { input_tokens: 100, output_tokens: 5 } },
  })).join('\n') + '\n');
  await syncSessionSource(data, 'claude', { complete: true, inputs: [{ path, kind: 'jsonl', sessionId: 'fixture' }] });
}

// 此函数的源代码仅在本次试验的 WebView 中执行。
async function measure(endpoint) {
  if (new URLSearchParams(location.search).has('view')) return;
  const now = () => performance.now();
  const delay = ms => new Promise(r => setTimeout(r, ms));
  const until = async (check, label, timeout = 20000) => {
    const end = now() + timeout;
    do {
      if (check()) return;
      await delay(20);
    } while (now() < end);
    throw Error('Timed out: ' + label);
  };
  const post = async message => {
    const response = await fetch(endpoint, { method: 'POST', body: JSON.stringify(message) });
    if (!response.ok) throw Error('Receipt failed: ' + message.phase);
  };
  try {
    await until(() => window.tud?.api && document.querySelector('button[aria-label="Settings"],button[aria-label="设置"],button[aria-label="設定"],button[aria-label="설정"]'), 'settings button');
    const calls = [];
    const request = window.tud.api.request;
    window.tud.api.request = async (...args) => {
      const response = await request(...args);
      calls.push({ route: args[0].split('?')[0], status: response.status, time: now() });
      return response;
    };
    const api = async (path, init) => {
      const reply = await request(path, init);
      if (reply.status !== 200) throw Error(path + ' ' + reply.status);
      return reply.body.data;
    };
    const result = { windowMs: now() };
    await post({ phase: 'ready' });
    const delays = [];
    let last = now(), running = true;
    const frame = stamp => {
      if (!running) return;
      if (stamp > last) delays.push(stamp - last);
      last = stamp;
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    result.totalTokens = (await api('/functions/tud-usage-summary')).totalTokens;
    const list = '/functions/tud-session-list?days=100&sources=claude&pageSize=12';
    const start = now();
    const pending = api(list).then(data => {
      result.coldMs = now() - start;
      result.sessions = data.pagination.totalSessions;
    });
    const open = now();
    document.querySelector('button[aria-label="Settings"],button[aria-label="设置"],button[aria-label="設定"],button[aria-label="설정"]').click();
    await until(() => document.querySelector('[role=dialog] [role=tab]'), 'open settings');
    result.settingsMs = now() - open;
    const close = ['Close settings', '关闭设置', '設定を閉じる', '설정 닫기'].map(label => '[role=dialog] button[aria-label="' + label + '"]').join(',');
    document.querySelector(close).click();
    await until(() => !document.querySelector('[role=dialog]'), 'close settings');
    await pending;
    const repeated = now();
    const pages = await Promise.all(Array.from({ length: 10 }, () => api(list)));
    result.tenQueriesMs = now() - repeated;
    if (!pages.every(page => page.pagination.totalSessions === result.sessions)) throw Error('Session results changed');
    await post({ phase: 'interrupt-analysis' });
    const retry = now();
    const recovered = await api(list);
    if (recovered.pagination.totalSessions !== result.sessions) throw Error('Session results changed after restart');
    result.restartMs = now() - retry;
    result.syncOk = (await api('/functions/tud-trigger-sync', { method: 'POST' })).ok;
    await delay(800);
    const focused = now();
    window.dispatchEvent(new Event('focus'));
    const observed = (route, after) => calls.some(call => call.route.endsWith(route) && call.status === 200 && call.time > after);
    await until(() => observed('tud-usage-dataset', focused), 'focus refresh');
    result.focusMs = now() - focused;
    // Keep the polling interval quiet: the probe must not drive idle rendering.
    running = false;
    result.activeFrameGapMs = Math.max(...delays);
    result.frames = delays.length;
    result.frameP95Ms = delays.sort((a, b) => a - b)[Math.floor(delays.length * 0.95)];
    await post({ phase: 'polling', result });
    await until(() => observed('tud-sync-status', focused + 1000), 'periodic refresh', 70000);
    result.pollMs = now() - focused;
    result.recheckedTokens = (await api('/functions/tud-usage-summary')).totalTokens;
    await post({ phase: 'done', result });
  } catch (error) {
    await post({ phase: 'error', message: String(error) });
  } finally { window.tud?.quit(); }
}

await seed();
let result, failure, start, readyMs, idleAt;
const ps = promisify(execFile);
const workers = role => [...Buffer.concat(outputLog).toString().matchAll(new RegExp('\\[tud-desktop\\] ' + role + ' worker ready pid=(\\d+)', 'g'))].map(match => Number(match[1]));
async function interruptAnalysis() {
  // 只在本次调试宿主、独立 owner 和分析进程三者亲子关系全部匹配时注入故障。
  const pid = workers('session analysis')[0];
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  const { pid: runtime, kind } = JSON.parse(await readFile(ownerFile, 'utf8'));
  assert.equal(kind, 'desktop');
  const parent = async id => Number((await ps('/bin/ps', ['-o', 'ppid=', '-p', String(id)])).stdout.trim());
  assert.equal(await parent(runtime), child.pid);
  assert.equal(await parent(pid), runtime);
  process.kill(pid, 'SIGKILL');
  for (let i = 0; i < 100; i++) {
    await wait(30);
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') return; throw error; }
  }
  throw Error('Analysis worker did not exit');
}
const mime = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = createServer(async (req, res) => {
  try {
    if (req.headers.host !== devUrl.host) { res.writeHead(400).end(); return; }
    const path = new URL(req.url, origin).pathname;
    if (path === receipt && req.method === 'POST' && req.headers.origin === origin) {
      let json = '';
      for await (const chunk of req) {
        json += chunk;
        if (json.length > 4096) throw Error('Invalid receipt');
      }
      const message = JSON.parse(json);
      if (message.phase === 'ready') readyMs = Date.now() - start;
      if (message.phase === 'interrupt-analysis') await interruptAnalysis();
      if (message.phase === 'polling') idleAt = Date.now();
      if (message.phase === 'done') result = message.result;
      if (message.phase === 'error') failure ??= message.message;
      console.log(JSON.stringify(message));
      res.writeHead(204).end();
      return;
    }
    if (req.method !== 'GET') { res.writeHead(405).end(); return; }
    res.setHeader('Cache-Control', 'no-store');
    if (path === '/prices.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ exact: { 'gpt-5': { input: 1, output: 2 } } }));
      return;
    }
    if (path === '/' || path === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(index.replace('</body>', '<script src="/probe.js"></script></body>'));
      return;
    }
    if (path === '/probe.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' }).end('(' + measure + ')(' + JSON.stringify(receipt) + ')');
      return;
    }
    if (!/^\/(?:assets|pets|clawd|dsh)\/[a-zA-Z0-9._/-]+$/.test(path) || path.includes('..')) { res.writeHead(404).end(); return; }
    const bytes = await readFile(join(renderer, path));
    res.writeHead(200, { 'Content-Type': mime[extname(path)] || 'application/octet-stream' }).end(bytes);
  } catch (error) { if (req.method === 'POST') failure = String(error); res.writeHead(400).end(); }
});
console.log('Isolated fixture:', root);
server.listen(Number(devUrl.port), devUrl.hostname);
await once(server, 'listening');
const env = {
  HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root,
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: root, LANG: 'en_US.UTF-8',
  QUOTERN_DEV_ISOLATED: '1', QUOTERN_DESKTOP_USER_DATA: profile, QUOTERN_DATA_DIR: data,
  QUOTERN_CONFIG_HOME: join(root, 'config-home'), TUD_PRICING_URL: origin + '/prices.json',
};
start = Date.now();
const child = spawn(host, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
const outputLog = [];
for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => outputLog.push(chunk));
const watchdog = setTimeout(() => child.kill(), 120000);
const ownerFile = join(data, 'tud.pid');
const samples = [];
let owner;
const sampler = setInterval(async () => {
  try {
    owner ??= JSON.parse(await readFile(ownerFile, 'utf8'));
    const pids = [child.pid, owner.pid, ...workers('sync'), ...workers('session analysis')];
    const { stdout } = await ps('/bin/ps', ['-o', 'pid=,pcpu=,rss=,time=', '-p', pids.join(',')]);
    samples.push({ at: Date.now(), processes: stdout.trim().split('\n').map(line => {
      const [pid, cpu, rss, time] = line.trim().split(/\s+/);
      const cpuMs = time.split(':').reduce((v, s) => v * 60 + Number(s), 0) * 1000;
      return { pid: Number(pid), cpu: Number(cpu), rssKiB: Number(rss), cpuMs };
    }) });
  } catch (error) {
    if (error.code !== 'ENOENT' && child.exitCode === null && !result) failure = String(error);
  }
}, 500);
try {
  const [code, signal] = await once(child, 'exit');
  assert.equal(failure, undefined, failure);
  assert.equal(code, 0, 'Host exited with ' + (signal || code));
  assert.equal(owner?.kind, 'desktop');
  assert.notEqual(owner.pid, child.pid);
  assert.equal(result?.sessions, sessions);
  assert.equal(result?.totalTokens, 3000000);
  assert.equal(result.recheckedTokens, result.totalTokens);
  assert.equal(result.syncOk, true);
  assert.ok(result.frames > 0 && result.pollMs > 0 && result.frameP95Ms > 0);
  await assert.rejects(access(ownerFile), { code: 'ENOENT' });
  await wait(200);
  const [initial, replacement] = workers('session analysis');
  assert.ok(initial && replacement && initial !== replacement);
  assert.ok(readyMs > 0 && idleAt > 0);
  const roles = { host: child.pid, sidecar: owner.pid, sync: workers('sync')[0], analysis: replacement };
  const metrics = {};
  for (const [role, pid] of Object.entries(roles)) {
    assert.ok(pid);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    const rows = samples.flatMap(sample => sample.processes.filter(row => row.pid === pid).map(row => ({ ...row, at: sample.at })));
    const idle = rows.filter(row => row.at > idleAt + 3000 && row.at < idleAt + result.pollMs - 2000);
    assert.ok(idle.length >= 2, 'insufficient idle samples for ' + role);
    const first = idle[0], last = idle.at(-1);
    const idleCpu = (last.cpuMs - first.cpuMs) / (last.at - first.at) * 100;
    assert.ok(Number.isFinite(idleCpu) && idleCpu >= 0);
    metrics[role] = { pid, peakRssKiB: Math.max(...rows.map(row => row.rssKiB)), idleRssKiB: last.rssKiB, idleCpuPct: Number(idleCpu.toFixed(2)) };
  }
  const summary = { readyMs, ...result, initialAnalysis: initial, metrics, samples: samples.length, cleanExit: true };
  await writeFile(join(root, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary));
} finally {
  clearTimeout(watchdog);
  clearInterval(sampler);
  server.close();
  await writeFile(join(root, 'processes.json'), JSON.stringify(samples));
  await writeFile(join(root, 'desktop.log'), Buffer.concat(outputLog));
}
