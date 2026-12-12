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
