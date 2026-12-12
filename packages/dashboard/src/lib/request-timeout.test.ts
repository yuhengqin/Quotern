import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { withRequestTimeout } from './request-timeout.ts';

test('finished reads release their owner listener after success and failure', async () => {
  const owner = new AbortController();
  let completed!: AbortSignal;
  assert.equal(await withRequestTimeout(owner.signal, async signal => { completed = signal; return 42; }), 42);
  const failure = new Error('HTTP 404');
  await assert.rejects(withRequestTimeout(owner.signal, async () => { throw failure; }), error => error === failure);
  assert.equal(getEventListeners(owner.signal, 'abort').length, 0);
  owner.abort();
  assert.equal(completed.aborted, false);
});

test('closing a view cancels the read and prevents a fallback after close', async () => {
  const owner = new AbortController();
  let active!: AbortSignal;
  const pending = withRequestTimeout(owner.signal, signal => {
    active = signal;
    return new Promise(() => {});
  });
  owner.abort();
  await assert.rejects(pending, error => error === owner.signal.reason);
  assert.equal(active.reason, owner.signal.reason);
  let called = false;
  await assert.rejects(withRequestTimeout(owner.signal, async () => { called = true; }), { name: 'AbortError' });
  assert.equal(called, false);
});

test('a stalled IPC read times out without cancelling the next poll', async () => {
  const owner = new AbortController();
  let active!: AbortSignal;
  await assert.rejects(withRequestTimeout(owner.signal, signal => {
    active = signal;
    return new Promise(() => {});
  }, 1), { name: 'TimeoutError' });
  assert.equal(active.reason.name, 'TimeoutError');
  assert.equal(getEventListeners(owner.signal, 'abort').length, 0);
  assert.equal(await withRequestTimeout(owner.signal, async () => 'retry'), 'retry');
});
