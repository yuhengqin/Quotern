import assert from 'node:assert/strict';
import test from 'node:test';
import { processMetrics } from './webview-metrics.mjs';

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
