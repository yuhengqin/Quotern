import assert from 'node:assert/strict';
import test from 'node:test';
import { measureForeground, processMetrics } from './webview-metrics.mjs';

const sample = (at, cpuMs, rssKiB = 1024) => ({
  at, processes: [{ pid: 42, cpuMs, rssKiB }, { pid: 43, cpuMs: 9000, rssKiB: 9000 }],
});

// Focus started at 1 s, refresh took 6 s. Polling completed at 27 s.
// The process was deliberately terminated after polling completed.
const window = { idleAt: 7000, idleEndAt: 27000, pollMs: 26000 };
test('idle measurements exclude focus delay, poll activity and post-poll termination', () => {
  const rows = [sample(9000, 100, 3000), sample(11000, 500), sample(21000, 520, 2000),
    sample(26000, 890), sample(28000, 0, 0)];
  const metrics = processMetrics(rows, 'sidecar', 42, window);
  assert.equal(metrics.idleCpuPct, 0.2);
  assert.equal(metrics.idleRssKiB, 2000);
  assert.equal(metrics.peakRssKiB, 3000);
  assert.equal(metrics.idleDurationMs, 10_000);
  assert.equal(metrics.idleSamples, 2);
});

test('a CPU counter reset during the idle interval is not masked', () => {
  assert.throws(() => processMetrics([sample(11000, 550), sample(13000, 0), sample(21000, 580)], 'sidecar', 42, window),
    /decreasing CPU time for sidecar/);
});

test('post-poll samples cannot fill a gap in idle evidence', () => {
  assert.throws(() => processMetrics([sample(11000, 500), sample(28000, 520)], 'host', 42, window),
    /insufficient idle samples for host/);
});

function dashboard(initial = 'visible') {
  const page = Object.assign(new EventTarget(), { visibilityState: initial });
  let clock = 0, shows = 0;
  const calls = [], starts = [];
  const visibility = state => {
    page.visibilityState = state;
    page.dispatchEvent(new Event('visibilitychange'));
  };
  const poll = (started, status = 200) => calls.push({ route: '/functions/tud-sync-status', status, started, time: clock });
  const measure = step => measureForeground({
    page, calls, now: () => clock,
    show() { shows++; visibility('visible'); },
    focus() {
      calls.push({ route: '/functions/tud-usage-dataset', status: 200, started: clock + 1, time: clock + 2, dataset: clock });
      clock += 2;
    },
    onPolling() { starts.push(clock); },
    async until(check, label, timeout) {
      const deadline = clock + timeout;
      while (!check()) {
        if (clock >= deadline) throw Error('Timed out: ' + label);
        clock += 1000;
        step({ clock, poll, visibility });
      }
    },
  });
  return { measure, starts, shows: () => shows };
}

test('a hidden window is restored once before focus and polling', async () => {
  const view = dashboard('hidden');
  const result = await view.measure(({ clock, poll }) => poll(clock));
  assert.equal(view.shows(), 1);
  assert.equal(result.focusMs, 2);
  assert.equal(result.pollMs, 8002);
});

test('an interrupted idle interval and its late probe cannot supply foreground evidence', async () => {
  const view = dashboard();
  const result = await view.measure(({ clock, poll, visibility }) => {
    if (clock === 10_002) {
      visibility('hidden');
      visibility('visible');
      poll(clock);
    }
    if (clock === 19_004) poll(10_001);
    if (clock === 20_004) poll(clock);
  });
  assert.deepEqual(view.starts, [2, 10_004]);
  assert.equal(result.interruptions, 1);
  assert.equal(result.focusDataset, 10_002);
  assert.equal(result.pollMs, 10_002);
});

test('a visible dashboard still fails when there is no successful periodic request', async () => {
  const view = dashboard();
  await assert.rejects(view.measure(({ clock, poll }) => poll(clock, 503)), /Timed out: periodic refresh/);
  assert.equal(view.shows(), 0);
});

test('repeated occlusion has a bounded wait and cannot keep raising the window', async () => {
  const view = dashboard();
  await assert.rejects(view.measure(({ visibility }) => visibility('hidden')), /Timed out: visible idle dashboard/);
  assert.equal(view.shows(), 1);
});
