import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

// Only for the detached, isolated process group spawned by a packaged test.
export function packagedProcessGroup(child) {
  assert.ok(Number.isSafeInteger(child.pid) && child.pid > 1);
  const group = -child.pid;
  let gone = false;
  function signal(value) {
    if (gone) return false;
    try { process.kill(group, value); return true; }
    catch (error) {
      if (error.code === 'ESRCH') { gone = true; return false; }
      // A zero-signal check can race group teardown. EPERM does not prove exit.
      if (value === 0 && error.code === 'EPERM') return true;
      throw error;
    }
  }
  async function waitForExit(timeoutMs) {
    const end = Date.now() + timeoutMs;
    while (true) {
      if ((child.exitCode !== null || child.signalCode !== null) && !signal(0)) return true;
      if (Date.now() >= end) return false;
      await delay(100);
    }
  }
  async function cleanup() {
    if (!signal(0)) return;
    signal('SIGTERM');
    if (!await waitForExit(5000)) {
      signal('SIGKILL');
      assert.ok(await waitForExit(5000), 'Could not reap this test process group');
    }
  }
  return { waitForExit, cleanup };
}
