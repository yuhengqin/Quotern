import assert from 'node:assert/strict';

export function processMetrics(samples, role, pid, { idleAt, idleEndAt }) {
  const rows = samples.flatMap(sample => sample.processes.filter(row => row.pid === pid).map(row => ({ ...row, at: sample.at })));
  // Both boundaries are host receipts. pollMs starts before focus refresh and includes its delay.
  const idle = rows.filter(row => row.at > idleAt + 3000 && row.at < idleEndAt - 2000);
  assert.ok(idle.length >= 2, 'insufficient idle samples for ' + role);
  const first = idle[0], last = idle.at(-1);
  const idleDurationMs = last.at - first.at;
  assert.ok(idle.every((row, i) => !i || row.cpuMs >= idle[i - 1].cpuMs), 'decreasing CPU time for ' + role);
  const idleCpu = (last.cpuMs - first.cpuMs) / idleDurationMs * 100;
  assert.ok(idleDurationMs > 0 && Number.isFinite(idleCpu), 'invalid idle interval for ' + role);
  return { pid, peakRssKiB: Math.max(...rows.map(row => row.rssKiB)), idleRssKiB: last.rssKiB,
    idleSamples: idle.length, idleDurationMs, idleCpuPct: Number(idleCpu.toFixed(2)) };
}

// 以下函数直接嵌入 WebView，不能捕获模块作用域中的变量。
// 探针仅限隔离 WebView，直接调用原始 request 的测试请求不会计入面板轮询。
export function observeDashboard() {
  const now = () => performance.now();
  const calls = [];
  const request = window.tud.api.request;
  window.tud.api.request = async (...args) => {
    const call = { route: args[0].split('?')[0], started: now() };
    calls.push(call);
    try {
      const response = await request(...args);
      call.status = response.status;
      if (call.route.endsWith('tud-usage-dataset') && response.status === 200) {
        const data = response.body.data;
        call.dataset = { tokens: data.summary.totalTokens, days: data.dailyRows.length, projects: data.projectRows.length };
      }
      return response;
    } finally { call.time = now(); }
  };
  const until = async (check, label, timeout) => {
    const end = now() + timeout;
    while (now() < end) {
      if (check()) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error('Timed out: ' + label);
  };
  return { request, calls, now, until, page: document, show: () => window.tud.showMainWindow(),
    focus: () => window.dispatchEvent(new Event('focus')) };
}

export async function measureForeground({ page, now, until, calls, show, focus, onPolling }) {
  let interruptions = 0;
  const hidden = () => page.visibilityState !== 'visible';
  const changed = () => { if (hidden()) interruptions++; };
  const observed = (route, after) => calls.find(call => call.route.endsWith(route)
    && call.status === 200 && call.started >= after && call.time !== undefined);
  const deadline = now() + 100_000;
  const remaining = timeout => Math.min(timeout, deadline - now());
  let restored = false;
  const visibleAndIdle = () => {
    // 完全被遮挡时面板会暂停轮询。只恢复本次验收窗口一次，避免持续抢焦点。
    if (hidden() && !restored) {
      restored = true;
      show();
    }
    return !hidden() && !calls.some(call => call.route.endsWith('tud-usage-dataset') && call.time === undefined);
  };
  page.addEventListener('visibilitychange', changed);
  try {
    while (now() < deadline) {
      await until(visibleAndIdle, 'visible idle dashboard', remaining(20_000));
      const attempt = interruptions;
      const interrupted = () => hidden() || interruptions !== attempt;
      const focused = now();
      focus();
      const refresh = () => observed('tud-usage-dataset', focused);
      await until(() => interrupted() || refresh(), 'focus refresh', remaining(20_000));
      if (interrupted()) continue;

      await onPolling?.();
      const after = now() + 8_000;
      const poll = () => observed('tud-sync-status', after);
      await until(() => interrupted() || poll(), 'periodic refresh', remaining(70_000));
      if (interrupted()) continue;

      const { started, time, dataset } = refresh();
      return { focusDispatchMs: started - focused, focusRequestMs: time - started,
        focusMs: time - focused, focusDataset: dataset, pollMs: poll().time - focused, interruptions };
    }
    throw Error('No continuous foreground interval');
  } finally {
    page.removeEventListener('visibilitychange', changed);
  }
}
