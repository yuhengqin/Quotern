import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { transformSync } from 'esbuild';
import type { AnalysisContext, AnalysisRequest } from './session-analysis-protocol.js';

class Child extends EventEmitter {
  stdout = new EventEmitter(); stderr = new EventEmitter(); pid = 500; killed = false; failSend = false; failSendAsync = false;
  messages: AnalysisRequest[] = [];
  send(message: AnalysisRequest, callback: (error: Error | null) => void) {
    if (this.failSend) throw new Error('send failed');
    if (this.failSendAsync) { queueMicrotask(() => callback(new Error('send failed asynchronously'))); return false; }
    this.messages.push(message); this.emit('sent', message); queueMicrotask(() => callback(null)); return true;
  }
  kill() { this.killed = true; queueMicrotask(() => this.emit('exit', 0)); return true; }
  ready() { this.emit('message', { type: 'ready', pid: this.pid }); }
}
const context = (): AnalysisContext => ({ dataDir: 'fixture', config: { statsSince: '2026-01-01T00:00:00Z' } as AnalysisContext['config'],
  bucketRevision: 1, collectSince: '2026-01-01T00:00:00Z', rows: [], pricingFingerprint: 'one', pricing: { builtin: { exact: {} }, overlay: null }, quotaState: null });
const url = 'http://tud.local/functions/tud-session-activity?days=7';
function loadHost(t: TestContext) {
  const children: Child[] = [];
  const code = transformSync(readFileSync(join(__dirname, '../../src/main/session-analysis-host.ts'), 'utf8'), { loader: 'ts', format: 'cjs', target: 'node22' }).code;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'console', '__dirname', code)((id: string) => id === 'node:child_process' ? { fork: (path: string, args: string[], options: unknown) => {
    assert.equal(path, join(__dirname, 'session-analysis-worker.cjs'));
    assert.deepEqual(args, []);
    assert.deepEqual(options, { execArgv: [], silent: true, serialization: 'advanced' });
    const child = new Child(); child.pid += children.length; children.push(child); return child;
  } } : require(id), module, module.exports, { log() {}, warn() {}, error() {} }, __dirname);
  const host = module.exports as { runSessionAnalysisRequest(url: string, init: undefined, snapshot: AnalysisContext): Promise<{ status: number; body: unknown }>; stopSessionAnalysisWorker(): Promise<void> };
  t.after(() => host.stopSessionAnalysisWorker());
  return { host, children };
}
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

test('analysis startup is shared and unchanged requests do not resend buckets or pricing', async t => {
  const { host, children } = loadHost(t);
  const first = host.runSessionAnalysisRequest(url, undefined, context());
  const second = host.runSessionAnalysisRequest(url, undefined, context());
  assert.equal(children.length, 1);
  children[0]!.ready(); await flush();
  assert.equal(children[0]!.messages.length, 2);
  assert.deepEqual(children[0]!.messages[0]!.snapshot.rows, []);
  assert.equal(children[0]!.messages[1]!.snapshot.rows, undefined);
  assert.equal(children[0]!.messages[1]!.snapshot.pricing, undefined);
  for (const message of children[0]!.messages) children[0]!.emit('message', { type: 'result', id: message.id, result: { status: 200, body: { query: message.id } } });
  assert.equal((await first).status, 200); assert.equal((await second).status, 200);
});

test('stopping during startup rejects callers and a late ready cannot revive that process', async t => {
  const { host, children } = loadHost(t);
  const old = host.runSessionAnalysisRequest(url, undefined, context()).catch(error => error);
  await host.stopSessionAnalysisWorker(); children[0]!.ready();
  assert.match((await old).message, /stopped/);
  const current = host.runSessionAnalysisRequest(url, undefined, context());
  children[1]!.ready(); await flush();
  const request = children[1]!.messages[0]!;
  children[0]!.emit('message', { type: 'error', id: request.id, error: 'obsolete' });
  children[1]!.emit('message', { type: 'result', id: request.id, result: { status: 200, body: 'current' } });
  assert.equal((await current).body, 'current');
});

test('an analysis timeout rejects pending work and terminates only its analysis process', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { host, children } = loadHost(t);
  const pending = host.runSessionAnalysisRequest(url, undefined, context()).catch(error => error);
  children[0]!.ready(); await flush(); t.mock.timers.tick(30000); await flush();
  assert.match((await pending).message, /timed out/);
  assert.equal(children[0]!.killed, true);
});

test('a failed send does not mark an unsent snapshot as applied', async t => {
  const { host, children } = loadHost(t);
  const first = host.runSessionAnalysisRequest(url, undefined, context()).catch(error => error);
  children[0]!.failSend = true; children[0]!.ready(); await flush();
  assert.match((await first).message, /send failed/);
  children[0]!.failSend = false;
  const next = host.runSessionAnalysisRequest(url, undefined, context()); await flush();
  const request = children[0]!.messages[0]!;
  assert.deepEqual(request.snapshot.rows, []);
  children[0]!.emit('message', { type: 'result', id: request.id, result: { status: 200, body: null } }); await next;
});

test('an asynchronous send failure terminates the worker and rejects pending work', async t => {
  const { host, children } = loadHost(t);
  const pending = host.runSessionAnalysisRequest(url, undefined, context());
  children[0]!.failSendAsync = true; children[0]!.ready();
  await assert.rejects(pending, /send failed asynchronously/);
  assert.equal(children[0]!.killed, true);
});

test('a spawn failure followed by close settles startup', async t => {
  const { host, children } = loadHost(t);
  const pending = host.runSessionAnalysisRequest(url, undefined, context());
  children[0]!.kill = () => false;
  children[0]!.emit('error', new Error('spawn failed'));
  children[0]!.emit('close', null);
  await assert.rejects(pending, /worker failed/);
});

test('a lost IPC channel fails all work immediately and retries with a fresh snapshot', async t => {
  const { host, children } = loadHost(t);
  const pending = [1, 2].map(() => host.runSessionAnalysisRequest(url, undefined, context()).catch(error => error));
  const old = children[0]!;
  old.ready(); await flush();
  old.emit('disconnect'); await flush();
  assert.equal(old.killed, true);
  for (const error of await Promise.all(pending)) assert.match(error.message, /disconnect/);
  const retry = host.runSessionAnalysisRequest(url, undefined, context());
  const replacement = children[1]!;
  replacement.ready(); await flush();
  const request = replacement.messages[0]!;
  assert.deepEqual(request.snapshot.rows, []);
  assert.ok(request.snapshot.pricing);
  old.emit('disconnect');
  replacement.emit('message', { type: 'result', id: request.id, result: { status: 200, body: 'new' } });
  assert.equal((await retry).body, 'new');
});

test('concurrent replacements cannot send another data directory to a newly started worker', async t => {
  const { host, children } = loadHost(t);
  const old = host.runSessionAnalysisRequest(url, undefined, context()).catch(error => error);
  const a = host.runSessionAnalysisRequest(url, undefined, { ...context(), dataDir: 'a' }).catch(error => error);
  const b = host.runSessionAnalysisRequest(url, undefined, { ...context(), dataDir: 'b' }).catch(error => error);
  await flush();
  for (const child of children) child.ready();
  await flush();
  for (const child of children) {
    assert.ok(new Set(child.messages.map(item => item.snapshot.dataDir)).size <= 1);
    for (const { id, snapshot } of child.messages) child.emit('message', { type: 'result', id, result: { status: 200, body: snapshot.dataDir } });
  }
  assert.match((await old).message, /replaced/);
  const results = await Promise.all([a, b]);
  assert.equal(results.filter(r => r.status === 200).length, 1);
  for (const [i, row] of results.entries()) {
    if (row.status) assert.equal(row.body, i === 0 ? 'a' : 'b');
    else assert.match(row.message, /replaced|stopped/);
  }
});

test('Claude and Codex send only source and time totals once per revision, including empty and legacy rows', async t => {
  const { host, children } = loadHost(t);
  const state = context();
  const base = { source: 'claude', project: 'private-project', model: 'private-model', hour_start: '2026-10-16T04:00:00Z',
    input_tokens: 2, cached_input_tokens: 3, cache_creation_input_tokens: 4, output_tokens: 5, reasoning_output_tokens: 6,
    total_tokens: 999, conversation_count: 1 };
  state.rows = [
    { ...base, pricing_requests: [{ ...base, timestamp: base.hour_start, id: 'private-request', sessionRef: 'b'.repeat(64) }] },
    { ...base, project: 'other', model: 'any', collector: 'desktop', total_tokens: 20 },
    { ...base, source: 'codex', conversation_count: 0, total_tokens: 0 },
    { ...base, hour_start: '2026-10-16T04:30:00Z', total_tokens: undefined, reasoning_output_tokens: undefined } as unknown as typeof base,
  ];
  const original = JSON.stringify(state.rows);
  const pending = host.runSessionAnalysisRequest(url, undefined, state);
  const child = children[0]!;
  child.ready();
  await flush();
  const request = child.messages[0]!;
  const rows = request.snapshot.rows!;
  child.emit('message', { type: 'result', id: request.id, result: { status: 200, body: {} } });
  await pending;
  assert.equal(rows.length, 3);
  assert.doesNotMatch(JSON.stringify(rows), /private-|pricing_requests|sessionRef|collector|model|project/);
  assert.deepEqual(rows[0], { source: base.source, hour_start: base.hour_start, input_tokens: 4, output_tokens: 10,
    cached_input_tokens: 6, cache_creation_input_tokens: 8, reasoning_output_tokens: 12, total_tokens: 1019, conversation_count: 2 });
  assert.equal(rows[1]!.source, 'codex');
  assert.equal(rows[2]!.reasoning_output_tokens, 0);
  assert.equal(JSON.stringify(state.rows), original);
  const update = host.runSessionAnalysisRequest(url, undefined, { ...state, bucketRevision: 2, rows: state.rows.slice(0, 1) });
  await flush();
  const second = child.messages[1]!;
  child.emit('message', { type: 'result', id: second.id, result: { status: 200, body: {} } });
  await update;
  assert.equal(second.snapshot.rows!.length, 1);
  assert.equal(second.snapshot.rows![0]!.input_tokens, 2);
});

test('a large snapshot yields to the host and keeps concurrent revisions in send order', async t => {
  const { host, children } = loadHost(t);
  const base = { source: 'claude', project: 'p', model: 'm', hour_start: '2026-10-16T04:00:00Z',
    input_tokens: 1, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0,
    total_tokens: 1, conversation_count: 1 };
  const state = { ...context(), rows: Array.from({ length: 40_000 }, () => base) };
  const pending = [state, state, { ...state, bucketRevision: 2, rows: [base] }].map(s => host.runSessionAnalysisRequest(url, undefined, s));
  const child = children[0]!;
  child.on('sent', message => queueMicrotask(() => child.emit('message', { type: 'result', id: message.id, result: { status: 200, body: {} } })));
  child.ready();
  await flush();
  const sentBeforeYield = child.messages.length;
  await Promise.all(pending);
  assert.equal(sentBeforeYield, 0);
  assert.deepEqual(child.messages.map(message => message.snapshot.bucketRevision), [1, 1, 2]);
  assert.deepEqual(child.messages.map(message => message.snapshot.rows?.[0]?.input_tokens), [40000, undefined, 1]);
});

test('stopping during a large snapshot never sends the stale request', async t => {
  const { host, children } = loadHost(t);
  const state = context();
  state.rows = Array(40_000).fill({ source: 'codex', hour_start: '2026-10-16T04:00:00Z',
    input_tokens: 1, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0 });
  const pending = host.runSessionAnalysisRequest(url, undefined, state).catch(error => error);
  children[0].ready();
  await flush();
  await host.stopSessionAnalysisWorker();
  assert.match((await pending).message, /stopped/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(children[0].messages.length, 0);
});
