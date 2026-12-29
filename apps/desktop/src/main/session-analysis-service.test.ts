import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { transformSync } from 'esbuild';
import { isSessionAnalysisRequest, sessionUsageRows, type AnalysisRequest, type AnalysisResult } from './session-analysis-protocol.js';

async function createService(core: typeof import('quotern-core')) {
  const code = transformSync(await readFile(join(__dirname, '../../src/main/session-analysis-service.ts'), 'utf8'), { loader: 'ts', format: 'cjs', target: 'node22' }).code;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code)((id: string) => id === 'quotern-core' ? core : require(id), module, module.exports);
  const { SessionAnalysisService } = module.exports as { SessionAnalysisService: new () => { request(request: AnalysisRequest): Promise<AnalysisResult> } };
  return new SessionAnalysisService();
}

test('analysis only accepts exact read-only routes', () => {
  assert.equal(isSessionAnalysisRequest('/functions/tud-subscription-usage'), true);
  assert.equal(isSessionAnalysisRequest('/functions/tud-tasks?page=1'), true);
  assert.equal(isSessionAnalysisRequest('/functions/tud-tasks', 'POST'), false);
  assert.equal(isSessionAnalysisRequest('/functions/tud-analysis-notes'), false);
  assert.equal(isSessionAnalysisRequest('/functions/tud-session-detail?source=claude&sessionId=one'), true);
  for (const url of ['/functions/tud-session-detail/extra', '/functions/tud-session-list-other', '/functions/tud-config', '/functions/tud-sync']) assert.equal(isSessionAnalysisRequest(url), false);
  assert.equal(isSessionAnalysisRequest('/functions/tud-session-list', 'POST'), false);
});

test('analysis uses current buckets and layered pricing while preserving validation and fresh session history', async t => {
  const core = await import('quotern-core');
  const original = core.getPricingSnapshot(); t.after(() => core.applyPricingSnapshot(original));
  const collector = await import(pathToFileURL(join(__dirname, '../../../../packages/core/dist/session-collector.js')).href);
  const directory = await mkdtemp(join(tmpdir(), 'quotern-analysis-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, 'fixture.jsonl');
  const write = async (tokens: number) => {
    await writeFile(input, JSON.stringify({ type: 'assistant', sessionId: 'one', cwd: 'C:/fixture', timestamp: '2026-10-16T04:00:00Z', message: { id: 'message', model: 'fixture', usage: { input_tokens: tokens, output_tokens: 0 } } }) + '\n');
    await collector.syncSessionSource(directory, 'claude', { complete: true, inputs: [{ path: input, sessionId: 'one', kind: 'jsonl' }] });
  };
  await write(1000);
  const service = await createService(core);
  const url = 'http://tud.local/functions/tud-session-activity?fromDate=2026-10-16&toDate=2026-10-16';
  const request: AnalysisRequest = { type: 'request', id: 1, url, snapshot: {
    dataDir: directory, config: { statsSince: '2026-01-01T00:00:00Z' } as AnalysisRequest['snapshot']['config'], collectSince: '2026-01-01T00:00:00Z', bucketRevision: 1,
    rows: await sessionUsageRows([{ source: 'claude', model: 'fixture', project: 'fixture', hour_start: '2026-10-16T04:00:00Z', input_tokens: 2000, total_tokens: 2000, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, conversation_count: 1 }]),
    pricingFingerprint: 'first', pricing: { builtin: { exact: { fixture: { input: 1 } } }, overlay: null }, quotaState: null,
  } };
  const tasks = await service.request({ ...request, url: url.replace('session-activity', 'tasks') });
  assert.equal(tasks.status, 200);
  assert.equal((tasks.body as { data: { tasks: { tokens: number }[] } }).data.tasks[0].tokens, 1000);
  const first = await service.request(request);
  const data = (first.body as { data: { totalTokens: number; sessions: Array<{ tokens: number; costUsd: number }> } }).data;
  assert.equal(first.status, 200); assert.equal(data.totalTokens, 2000); assert.equal(data.sessions[0]!.tokens, 1000); assert.equal(data.sessions[0]!.costUsd, 0.001);
  const warm: AnalysisRequest = { ...request, id: 2, snapshot: { ...request.snapshot, rows: undefined, pricing: undefined } };
  assert.deepEqual((await service.request(warm)).body, first.body, 'unchanged snapshots keep a usable app and range cache');
  await write(3000);
  assert.equal(((await service.request(warm)).body as { data: { sessions: Array<{ tokens: number }> } }).data.sessions[0]!.tokens, 3000, 'session-only changes remain visible without new buckets');
  const priced = await service.request({ ...warm, snapshot: { ...warm.snapshot, pricingFingerprint: 'second', pricing: { builtin: { exact: { fixture: { input: 2 } } }, overlay: null } } });
  assert.equal((priced.body as { data: { sessions: Array<{ costUsd: number }> } }).data.sessions[0]!.costUsd, 0.006);
  const current = { ...warm, snapshot: { ...warm.snapshot, pricingFingerprint: 'second' } };
  const base = { source: 'claude', project: 'project-a', model: 'fixture', hour_start: '2026-10-16T04:00:00.000Z',
    input_tokens: 900, output_tokens: 100, cached_input_tokens: 5, cache_creation_input_tokens: 2, reasoning_output_tokens: 3, total_tokens: 1010, conversation_count: 1 };
  const source = 'antigravity';
  const files = Object.fromEntries(['a', 'b'].map(sessionId => [sessionId, { complete: true, context: { sessionId },
    messages: { m: { source, sessionId, id: 'm', timestamp: base.hour_start, role: 'assistant' } },
  }]));
  await writeFile(join(directory, 'sessions/antigravity.json'), JSON.stringify({ version: 13, source, complete: true, files }));
  const rows = [base, { ...base, project: 'other' }, { ...base, model: 'another' },
    { ...base, hour_start: '2026-10-16T04:30:00.000Z' }, { ...base, source: 'codex' },
    { ...base, source, project: 'a', model: 'gemini-neon' }, { ...base, source, project: 'b', model: 'antigravity-unknown' },
    { ...base, source, project: 'a', model: 'second-model' },
    { ...base, hour_start: '2026-10-18T04:00:00.000Z' }];
  const full = new core.BucketStore();
  full.replace(rows, [], request.snapshot.collectSince);
  const direct = core.createLocalApiApp({ dataDir: directory, sessionActionsIpc: true, getConfig: () => request.snapshot.config, bucketStore: full });
  const compact = { ...current, snapshot: { ...current.snapshot, bucketRevision: 2, rows: await sessionUsageRows(rows) } };
  assert.ok(compact.snapshot.rows!.filter(row => row.source !== source).every(row => !('model' in row) && !('project' in row)));
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 12) });
  const routes = ['session-activity', 'session-list', 'session-detail', 'performance', 'usage-sessions', 'tasks', 'subscription-usage'];
  for (const [index, route] of routes.entries()) {
    const endpoint = url.replace('session-activity', route) + (route === 'session-detail' ? '&source=claude&sessionId=one' : '');
    const expected = await direct.request(endpoint);
    const actual = await service.request({ ...compact, url: endpoint, snapshot: { ...compact.snapshot, rows: index ? undefined : compact.snapshot.rows } });
    assert.equal(expected.status, 200, route);
    assert.equal(actual.status, expected.status, route);
    assert.deepEqual(actual.body, await expected.json(), route);
  }
  const filtered = await service.request({ ...compact, url: url.replace('session-activity', 'session-list') + '&model=second-model' });
  const matches = (filtered.body as { data: { sessions: { sessionId: string }[] } }).data.sessions;
  assert.deepEqual(matches.map(row => row.sessionId), ['a']);
  assert.equal((await service.request({ ...compact, url: url.replace('activity', 'detail') + '&source=claude' })).status, 400);
  assert.equal((await service.request({ ...compact, init: { headers: { Origin: 'https://evil.example' } } })).status, 403);
  await assert.rejects(service.request({ ...compact, init: { method: 'POST' } }), /invalid/);
});

test('analysis preserves both projects when one stored row omits a token component', async t => {
  const core = await import('quotern-core');
  const original = core.getPricingSnapshot();
  t.after(() => core.applyPricingSnapshot(original));
  const dataDir = await mkdtemp(join(tmpdir(), 'quotern-partial-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await mkdir(join(dataDir, 'queue'));
  const service = await createService(core);
  const bucketStore = new core.BucketStore();
  const collectSince = '2026-12-01T00:00:00Z';
  const config = { statsSince: collectSince } as AnalysisRequest['snapshot']['config'];
  const direct = core.createLocalApiApp({ dataDir, bucketStore, getConfig: () => config });
  const url = 'http://tud.local/functions/tud-session-activity?fromDate=2026-12-09&toDate=2026-12-09';
  const row = { source: 'codex', project: 'A', model: 'gpt-5', hour_start: '2026-12-09T10:00:00.000Z',
    input_tokens: 10, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0, total_tokens: 10, conversation_count: 1 };
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 12) });
  for (const field of ['cache_creation_input_tokens', 'cached_input_tokens', 'input_tokens', 'output_tokens', 'reasoning_output_tokens']) {
    const partial = { ...row, project: 'B', output_tokens: field === 'input_tokens' ? 10 : 0, [field]: undefined };
    for (const pair of [[row, partial], [partial, row]]) {
      await writeFile(join(dataDir, 'queue/2026-12.jsonl'), pair.map(item => JSON.stringify(item) + '\n').join(''));
      await bucketStore.reload(dataDir, collectSince);
      const expected = await direct.request(url);
      assert.equal(expected.status, 200);
      const body = await expected.json() as { data: { totalTokens: number; otherTokens: number } };
      assert.deepEqual([body.data.totalTokens, body.data.otherTokens], [20, 20]);
      const rows = await sessionUsageRows(bucketStore.getRows());
      assert.equal(rows.length, 1);
      const request: AnalysisRequest = { type: 'request', id: 1, url, snapshot: {
        dataDir, config, collectSince, bucketRevision: bucketStore.getRevision(), rows,
        pricingFingerprint: 'fixture', pricing: original, quotaState: null,
      } };
      const actual = await service.request(request);
      assert.equal(actual.status, expected.status);
      assert.deepEqual(actual.body, body, field);
      assert.deepEqual(JSON.parse(JSON.stringify(rows)), rows, field);
    }
  }
});
