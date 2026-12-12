import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFile, mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalApiApp } from '../src/server/local-api.js';
import { BucketStore } from '../src/server/state.js';
import { applyRemotePricingOverlay, resetPricingRuntime } from '../src/pricing/index.js';
import { encodeUsageBatch, NEXT_CURSORS, PENDING_BATCH } from '../src/queue/storage.js';
import { syncSessionSource } from '../src/session-collector.js';
import { withDataTransaction } from '../src/data-transaction.js';
import type { TudConfig } from '../src/types.js';

test('achievements defer during collection without evaluating partial history, claiming notices or accepting writes', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'quotern-awards-sync-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const app = createLocalApiApp({ dataDir, bucketStore: new BucketStore(), getConfig: () => ({} as TudConfig) });
  const path = '/functions/tud-achievements';
  const post = (input: unknown) => app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
  const claim = () => post({ operation: 'claim-notice' });
  const state = join(dataDir, 'achievements', 'state.json');
  const queue = join(dataDir, 'queue');
  const row = { hour_start: '2024-01-01T00:00:00Z', source: 'codex', model: 'gpt-5', project: 'app', input_tokens: 1_000_000,
    output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 1_000_000, conversation_count: 1 };
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { started = resolve; });
  const writing = withDataTransaction(dataDir, async () => {
    await mkdir(queue);
    await writeFile(join(queue, '2024-01.jsonl'), JSON.stringify({ ...row, input_tokens: 1_000_000_000, total_tokens: 1_000_000_000 }) + '\n');
    started();
    await gate;
    await writeFile(join(queue, '2024-01.jsonl'), JSON.stringify(row) + '\n');
  });
  await Promise.race([ready, writing]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const [read, notice] = await Promise.race([
      Promise.all([app.request(path), claim()]),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('blocked on collection')), 1500); }),
    ]);
    for (const response of [read, notice]) {
      assert.equal(response.status, 202);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual((await response.json()).data, { pending: true });
    }
    clearTimeout(timer);
    const write = await Promise.race([
      post({ operation: 'preferences', celebrationsEnabled: false }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('edit blocked on collection')), 4000); }),
    ]);
    assert.equal(write.status, 409);
    assert.equal((await write.json()).success, false);
    assert.equal((await post({ operation: 'invalid' })).status, 400);
    await assert.rejects(readFile(state), { code: 'ENOENT' });
  } finally {
    clearTimeout(timer);
    release();
    await writing;
  }
  const { snapshot, notice } = (await (await claim()).json()).data;
  assert.equal(snapshot.summary.totalTokens, 1_000_000);
  assert.equal(snapshot.preferences.celebrationsEnabled, true);
  assert.equal(notice.historical, true);
  assert.ok(notice.ids.includes('tokens-1000000'));
  assert.ok(!notice.ids.includes('tokens-1000000000'));
  assert.deepEqual((await (await claim()).json()).data.notice.ids, []);
  await writeFile(state, '{broken');
  assert.equal((await app.request(path)).status, 500, 'real storage failures remain visible');
});

test('focus reuses unchanged achievement days but rechecks sessions, pricing and committed or pending queue changes', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'quotern-awards-focus-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  t.after(resetPricingRuntime);
  const queue = join(dataDir, 'queue');
  const path = join(queue, '2024-01.jsonl');
  await mkdir(queue);
  const row = { hour_start: '2024-01-02T00:00:00Z', source: 'claude', model: 'awards-fixture', project: 'P',
    input_tokens: 1_000_000, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0, total_tokens: 1_000_000, conversation_count: 1 };
  await writeFile(path, JSON.stringify(row) + '\n');
  const app = createLocalApiApp({ dataDir, bucketStore: new BucketStore(), getConfig: () => ({ statsSince: '2026-01-01' } as TudConfig) });
  const read = async () => {
    const response = await app.request('/functions/tud-achievements');
    assert.equal(response.status, 200);
    return (await response.json()).data.summary;
  };
  const { default: io } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const spy = t.mock.method(io, 'createReadStream');
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  const reads = () => spy.mock.calls.filter(call => call.arguments[0] === path).length;
  applyRemotePricingOverlay({ exact: { 'awards-fixture': { input: 1 } } });
  assert.equal((await read()).totalCostUsd, 1);
  assert.equal((await read()).totalTokens, 1_000_000);
  assert.equal(reads(), 1, 'a focus refresh must not parse an unchanged queue twice');
  const log = join(dataDir, 'session.jsonl');
  await writeFile(log, JSON.stringify({ type: 'assistant', sessionId: 'fixture', timestamp: row.hour_start,
    message: { id: 'm', model: row.model, usage: { input_tokens: 1 } } }) + '\n');
  await syncSessionSource(dataDir, 'claude', { complete: true, inputs: [{ path: log, kind: 'jsonl', sessionId: 'fixture' }] });
  assert.equal((await read()).sessionCount, 1);
  assert.equal(reads(), 1);
  applyRemotePricingOverlay({ exact: { 'awards-fixture': { input: 3 } } });
  assert.equal((await read()).totalCostUsd, 3);
  await appendFile(path, JSON.stringify({ ...row, input_tokens: 40, total_tokens: 40 }) + '\n');
  assert.equal((await read()).totalTokens, 40);
  await writeFile(join(queue, '2024-02.jsonl'), JSON.stringify({ ...row, hour_start: '2024-02-01T00:00:00Z' }) + '\n');
  assert.equal((await read()).totalTokens, 1_000_040);
  const cursors = '{"claude":{"files":{}}}';
  await writeFile(join(dataDir, NEXT_CURSORS), cursors);
  await writeFile(join(dataDir, PENDING_BATCH), encodeUsageBatch([row], cursors));
  assert.equal((await read()).totalTokens, 2_000_000);
  assert.equal((await read()).totalTokens, 2_000_000, 'recovered absolute usage remains idempotent');
  await rm(join(queue, '2024-02.jsonl'));
  assert.equal((await read()).totalTokens, 1_000_000);
});

test('shared achievement API reads complete disk history independently of current dashboard floor and validates local mutations', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'quotern-awards-api-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await mkdir(join(dataDir, 'queue'));
  const row = { hour_start: '2024-01-01T00:00:00Z', source: 'codex', model: 'gpt-5', project: 'app', input_tokens: 1000000, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 1000000, conversation_count: 1 };
  await writeFile(join(dataDir, 'queue', '2024-01.jsonl'), JSON.stringify(row) + '\n');
  const app = createLocalApiApp({ dataDir, bucketStore: new BucketStore(), getConfig: () => ({ deviceId: 'test', statsSince: '2026-10-01T00:00:00Z' } as TudConfig) });
  const path = '/functions/tud-achievements';
  const response = await app.request(path);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.equal(body.data.summary.totalTokens, 1000000);
  assert.equal(body.data.coverage.fromDate, '2024-01-01');
  const post = (input: unknown, origin = 'http://localhost:5194') => app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(input) });
  assert.equal((await post({ operation: 'preferences', showcaseIds: ['tokens-1000000'] })).status, 200);
  assert.equal((await post({ operation: 'preferences', showcaseIds: ['tokens-1000000000'] })).status, 400);
  assert.equal((await post({ operation: 'preferences', celebrationsEnabled: 'yes' })).status, 400);
  assert.equal((await post({ operation: 'remove-everything' })).status, 400);
  assert.equal((await post({ operation: 'claim-notice' }, 'https://evil.example')).status, 403);
  assert.equal((await app.request(path, { headers: { Origin: 'null' } })).status, 403);
  const malformed = await app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{broken' });
  assert.equal(malformed.status, 400);
  const reopened = await (await app.request(path)).json();
  assert.deepEqual(reopened.data.preferences.showcaseIds, ['tokens-1000000']);
});

test('achievement origins use the requested LAN host while preserving local and fallback access', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'quotern-awards-lan-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const app = createLocalApiApp({ dataDir, bucketStore: new BucketStore(), getConfig: () => ({ deviceId: 'test' } as TudConfig) });
  const path = '/functions/tud-achievements';
  const post = (origin: string | undefined, host?: string, url = `http://0.0.0.0:8252${path}`) => app.request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}), ...(host ? { Host: host } : {}) },
    body: JSON.stringify({ operation: 'preferences', celebrationsEnabled: false }),
  });
  assert.equal((await post('http://192.168.0.50:5194', '192.168.0.50:8252')).status, 200);
  for (const origin of ['https://evil.example', 'http://192.168.0.51:5194', 'null', 'ftp://192.168.0.50']) {
    assert.equal((await post(origin, '192.168.0.50:8252')).status, 403, origin);
  }
  assert.equal((await post('http://127.0.0.1:5194', '192.168.0.50:8252')).status, 200);
  assert.equal((await post(undefined, '192.168.0.50:8252')).status, 200);
  assert.equal((await post('http://192.168.0.50:5194', undefined, `http://192.168.0.50:8252${path}`)).status, 200);
  for (const listenHost of ['0.0.0.0', '127.0.0.1']) {
    assert.equal((await post('http://evil.example:8252', 'evil.example:8252', `http://${listenHost}:8252${path}`)).status, 403);
  }
});
