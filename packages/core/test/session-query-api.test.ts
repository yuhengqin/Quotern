import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncSessionSource, readSessionHistory, isSessionHistoryCurrent } from '../src/session-collector.js';
import { createLocalApiApp } from '../src/server/local-api.js';
import { BucketStore } from '../src/server/state.js';
import type { TudConfig } from '../src/types.js';
import { applyPricingSnapshot, getPricingSnapshot, getModelPricing } from '../src/pricing/index.js';
import { SessionQueryService } from '../src/session-query.js';
import { readSessionReport } from '../src/session-report.js';

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'quotern-session-pages-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const input = join(dataDir, 'fixture.jsonl');
  const events = Array.from({ length: 27 }, (_, i) => [
    { type: 'assistant', sessionId: `s${String(i).padStart(2, '0')}`, cwd: i % 2 ? 'C:/alpha' : 'C:/beta', timestamp: `2026-10-16T04:${String(i).padStart(2, '0')}:00Z`, message: { id: `m${i}`, model: i % 2 ? 'model-a' : 'model-b', usage: { input_tokens: i + 1, output_tokens: 1 } } },
    { type: 'custom-title', sessionId: `s${String(i).padStart(2, '0')}`, customTitle: `Session ${i}` },
  ]).flat();
  await writeFile(input, events.map(row => JSON.stringify(row)).join('\n') + '\n');
  const discovered = { complete: true, inputs: [{ path: input, sessionId: 'fixture', kind: 'jsonl' as const }] };
  await syncSessionSource(dataDir, 'claude', discovered);
  const bucketStore = new BucketStore();
  const app = createLocalApiApp({ dataDir, bucketStore, getConfig: () => ({ statsSince: '2026-01-01T00:00:00Z' } as TudConfig) });
  return { dataDir, input, discovered, bucketStore, app, events };
}
const scope = 'fromDate=2026-10-16&toDate=2026-10-16';

test('Antigravity models match only existing sessions in the same window without assigning estimated usage', async t => {
  const { app, bucketStore, dataDir } = await fixture(t);
  const source = 'antigravity', timestamp = '2026-10-16T04:02:00Z';
  const files = Object.fromEntries(['s00', 'unknown-model', 'multiple'].map(sessionId => [sessionId, {
    context: { sessionId }, complete: true, messages: { m: { source, sessionId, timestamp, id: 'm', role: 'assistant' } },
  }]));
  await writeFile(join(dataDir, 'sessions/antigravity.json'), JSON.stringify({ version: 13, source, complete: true, files }));
  const bucket = (project: string, model: string, hour_start = '2026-10-16T04:00:00Z', tokens = 10) => ({
    source, project, model, hour_start, input_tokens: tokens, output_tokens: 0, cached_input_tokens: 0,
    cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: tokens, conversation_count: 1,
  });
  const rows = [
    bucket('s00', 'gemini-neon'), bucket('unknown-model', 'antigravity-unknown'), bucket('missing', 'unmatched'),
    bucket('multiple', 'gemini-neon'), bucket('multiple', 'other-model'), bucket('s00', 'gemini-neon', '2026-10-16T04:30:00Z'),
    bucket('s00', 'outside', '2026-10-15T04:00:00Z'), bucket('unknown-model', 'withdrawn', undefined, 0),
    { ...bucket('unknown-model', 'other-source'), source: 'claude' },
  ];
  bucketStore.apply(rows);
  const get = async (route: string) => {
    const response = await app.request('/functions/tud-session-' + route);
    assert.equal(response.status, 200);
    return (await response.json()).data;
  };
  const list = 'list?' + scope;
  const all = await get(list);
  assert.deepEqual(all.facets.models, ['gemini-neon', 'model-a', 'model-b', 'other-model']);
  const agent = await get(list + '&sources=antigravity');
  assert.deepEqual(agent.facets.models, ['gemini-neon', 'other-model']);
  assert.equal(agent.pagination.totalSessions, 3);
  assert.equal(agent.totalTokens, 60);
  assert.equal(agent.attributedTokens, 0);
  assert.ok(agent.sessions.every((row: { tokens: number | null; costUsd: number | null }) => row.tokens === null && row.costUsd === null));
  const selected = await get(list + '&model=gemini-neon');
  assert.deepEqual(selected.facets.sources, [{ value: source, count: 2 }]);
  assert.equal((await get(list + '&q=GEMINI-NEON')).pagination.totalSessions, 2);
  const detail = (await get('detail?' + scope + '&source=antigravity&sessionId=s00')).session;
  assert.equal(detail.model, 'gemini-neon');
  assert.deepEqual(detail.modelNames, ['gemini-neon']);
  assert.deepEqual(detail.models, []);
  assert.equal((await get(list + '&q=unknown-model')).sessions[0].model, 'unknown');
  const csv = (await get(list + '&model=other-model&format=export')).csv;
  assert.match(csv, /"antigravity","multiple"/);
  assert.equal(csv.trim().split('\r\n').length, 2);
  assert.equal((await get('activity?' + scope + '&model=other-model')).sessions.length, 1);
  const partial = await get('list?fromTime=2026-10-16T04:01:00Z&toTime=2026-10-16T04:30:00Z&sources=antigravity');
  assert.equal(partial.pagination.totalSessions, 3);
  assert.deepEqual(partial.facets.models, []);

  await mkdir(join(dataDir, 'queue'), { recursive: true });
  await writeFile(join(dataDir, 'config.json'), JSON.stringify({ statsSince: '2026-01-01T00:00:00Z' }));
  await writeFile(join(dataDir, 'queue/2026-10.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const report = await readSessionReport(dataDir, { fromDate: '2026-10-16', toDate: '2026-10-16', model: 'other-model' });
  assert.deepEqual(report.sessions.map(row => row.sessionId), ['multiple']);
  bucketStore.apply([bucket('unknown-model', 'new-model')]);
  assert.equal((await get(list + '&model=new-model')).pagination.totalSessions, 1);
});

test('repeated accounting reuses model matching and an updated pricing snapshot invalidates it', () => {
  const original = getPricingSnapshot();
  let scans = 0;
  const exact = new Proxy({ known: { input: 1 } }, { ownKeys(target) { scans++; return Reflect.ownKeys(target); } });
  try {
    applyPricingSnapshot({ builtin: { exact }, overlay: null });
    assert.equal(getModelPricing('unlisted-fixture').input, 0);
    const firstScans = scans;
    assert.ok(firstScans > 0);
    for (let i = 0; i < 20; i++) assert.equal(getModelPricing('unlisted-fixture').input, 0);
    assert.equal(scans, firstScans, 'unchanged catalog must not be searched again for every observation');
    applyPricingSnapshot({ builtin: { exact: { 'unlisted-fixture': { input: 7 } } }, overlay: null });
    assert.equal(getModelPricing('unlisted-fixture').input, 7);
  } finally { applyPricingSnapshot(original); }
});

test('unchanged history reuses materialized arrays across ranges and concurrent reads', async t => {
  const { dataDir } = await fixture(t);
  const [a, b] = await Promise.all([readSessionHistory(dataDir, ['claude']), readSessionHistory(dataDir, ['claude'])]);
  const c = await readSessionHistory(dataDir, ['claude'], { fromDate: '2026-10-16', toDate: '2026-10-16' });
  assert.equal(a.messages, b.messages);
  assert.equal(a.observations, c.observations);
  assert.equal(a.evidence, c.evidence);
});

test('list pages return lightweight rows and complete counts; filters and sorting run before slicing', async t => {
  const { app } = await fixture(t);
  const response = await app.request(`/functions/tud-session-list?${scope}&page=2&pageSize=12&sort=recent`);
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.deepEqual(data.pagination, { page: 2, pageSize: 12, pages: 3, totalRoots: 27, totalSessions: 27, from: 13, to: 24 });
  assert.equal(data.sessions.length, 12);
  assert.equal(data.sessions[0].sessionId, 's14');
  assert.equal(data.sessions[0].detailLevel, 'summary');
  assert.equal(data.sessions[0].insights, undefined);
  assert.equal(data.sessions[0].models, undefined);
  assert.equal(data.sessions[0].taskSeconds, 0);
  assert.equal(data.sessions[0].taskTimingKind, 'estimated');
  assert.deepEqual(data.facets.models, ['model-a', 'model-b']);
  const filtered = (await (await app.request(`/functions/tud-session-list?${scope}&model=model-a&sort=tokens&direction=ascending&pageSize=12&page=99`)).json()).data;
  assert.equal(filtered.pagination.page, 2);
  assert.equal(filtered.pagination.totalSessions, 13);
  assert.equal(filtered.sessions[0].sessionId, 's25');
  const searched = (await (await app.request(`/functions/tud-session-list?${scope}&q=Session%202&sort=recent`)).json()).data;
  assert.equal(searched.pagination.totalSessions, 8);
});

test('summary pages expose recorded, estimated, zero and unavailable task times without hydrating details', async t => {
  const { dataDir, bucketStore } = await fixture(t);
  const history = await readSessionHistory(dataDir, ['claude']);
  for (const sessionId of ['recorded', 'zero', 'unknown']) {
    history.messages.push({ ...history.messages[0]!, source: 'codex', sessionId });
    history.observations.push({ ...history.observations[0]!, source: 'codex', sessionId });
  }
  history.evidence.push({ source: 'codex', sessionId: 'zero', id: 'parent', kind: 'metadata', timestamp: '2026-10-16T03:00:00Z', parentId: 'recorded', relationKind: 'subagent' });
  history.timingEvents.push(
    { source: 'codex', sessionId: 'recorded', id: 'end', kind: 'task-end', turnId: 'recorded-turn', timestamp: '2026-10-16T04:03:00Z', durationMs: 90_000 },
    { source: 'codex', sessionId: 'zero', id: 'end', kind: 'task-end', turnId: 'zero-turn', timestamp: '2026-10-16T04:03:00Z', durationMs: 0 },
    { source: 'claude', sessionId: 's00', id: 'user', kind: 'user', timestamp: '2026-10-16T04:00:00Z' },
    { source: 'claude', sessionId: 's00', id: 'activity', kind: 'activity', timestamp: '2026-10-16T04:01:30Z' },
  );
  const queries = new SessionQueryService({ dataDir, bucketStore, getConfig: () => ({ statsSince: '2026-01-01T00:00:00Z' } as TudConfig) }, async () => history);
  const query = { days: 7, bounds: { fromDate: '2026-10-16', toDate: '2026-10-16' } };
  for (const sort of ['recent', 'duration'] as const) {
    const page = await queries.list(query, { sort, pageSize: 48 });
    for (const [sessionId, seconds, kind] of [['recorded', 90, 'recorded'], ['zero', 0, 'recorded'], ['unknown', null, 'unavailable'], ['s00', 90, 'estimated']] as const) {
      const row = page.sessions.find(row => row.sessionId === sessionId)!;
      assert.equal(row.taskSeconds, seconds, `${sort}: ${sessionId}`);
      assert.equal(row.taskTimingKind, kind, `${sort}: ${sessionId}`);
      assert.equal(row.detailLevel, 'summary');
      assert.equal(row.models, undefined);
      assert.equal(row.insights, undefined);
    }
  }
});

test('details load an exact session within the frozen window and export includes off-page matches', async t => {
  const { app } = await fixture(t);
  const response = await app.request(`/functions/tud-session-detail?${scope}&source=claude&sessionId=s00`);
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.session.sessionId, 's00');
  assert.equal(data.session.models[0].tokens, 2);
  assert.ok(data.session.insights);
  assert.notEqual(data.session.detailLevel, 'summary');
  assert.equal(data.range.kind, 'selected');
  const missing = (await (await app.request('/functions/tud-session-detail?fromDate=2026-10-17&toDate=2026-10-17&source=claude&sessionId=s00')).json()).data;
  assert.equal(missing.session, null);
  const csv = await (await app.request(`/functions/tud-session-list?${scope}&page=2&model=model-a&format=csv`)).text();
  assert.ok(csv.includes('s01'));
  assert.ok(csv.includes('s25'));
  assert.ok(!csv.includes('s00'));
  for (const route of ['tud-session-list', 'tud-session-detail']) {
    assert.equal((await app.request(`/functions/${route}?${scope}&source=claude&sessionId=s00`, { headers: { Origin: 'https://evil.example' } })).status, 403);
  }
});

test('warm pages observe session-only writes and bucket revisions without contaminating other filters', async t => {
  const { app, dataDir, input, discovered, events, bucketStore } = await fixture(t);
  const route = `/functions/tud-session-list?${scope}&sort=tokens&direction=descending`;
  const first = (await (await app.request(route)).json()).data;
  assert.equal(first.sessions[0].tokens, 28);
  events[52] = { ...events[52], message: { id: 'm26', model: 'model-b', usage: { input_tokens: 100, output_tokens: 1 } } } as typeof events[number];
  await writeFile(input, events.map(row => JSON.stringify(row)).join('\n') + '\n');
  await syncSessionSource(dataDir, 'claude', discovered);
  const next = (await (await app.request(route)).json()).data;
  assert.equal(next.sessions[0].tokens, 101);
  assert.equal(next.sessions[0].sessionId, 's26');
  bucketStore.apply([{ source: 'claude', model: 'fixture', project: 'fixture', hour_start: '2026-10-16T04:00:00Z', input_tokens: 1000, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 1000, conversation_count: 1 }]);
  const total = (await (await app.request(route)).json()).data;
  assert.equal(total.totalTokens, 1000);
  const empty = (await (await app.request(route + '&q=does-not-exist')).json()).data;
  assert.equal(empty.sessions.length, 0);
  assert.equal((await (await app.request(route)).json()).data.pagination.totalSessions, 27);
});

test('invalid page sizes and malformed detail identities fail instead of broadening the query', async t => {
  const { app } = await fixture(t);
  for (const query of ['page=0', 'page=1.5', 'pageSize=0', 'pageSize=10000', 'direction=wrong', 'sort=wrong']) {
    assert.equal((await app.request(`/functions/tud-session-list?${scope}&${query}`)).status, 400, query);
  }
  assert.equal((await app.request(`/functions/tud-session-detail?${scope}&source=claude`)).status, 400);
});

test('root pagination keeps children on their parent page and exact details retain complete related usage', async t => {
  const { app, dataDir } = await fixture(t);
  const inputs = [];
  for (let i = 0; i < 15; i++) {
    const child = i >= 13, sessionId = child ? `child-${i}` : `root-${i}`;
    const parentId = i === 13 ? 'root-0' : 'root-12';
    const path = join(dataDir, `${sessionId}.jsonl`);
    await writeFile(path, [
      { type: 'session_meta', timestamp: '2026-10-16T03:00:00Z', payload: { id: sessionId, ...(child ? { source: { subagent: { thread_spawn: { parent_thread_id: parentId } } } } : {}) } },
      { type: 'event_msg', timestamp: `2026-10-16T05:${String(i).padStart(2, '0')}:00Z`, payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10, output_tokens: 2 } } } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    inputs.push({ path, sessionId, kind: 'jsonl' as const });
  }
  await syncSessionSource(dataDir, 'codex', { complete: true, inputs });
  const route = `/functions/tud-session-list?${scope}&sources=codex&sort=recent`;
  const first = (await (await app.request(route)).json()).data;
  assert.equal(first.pagination.totalRoots, 13);
  assert.equal(first.pagination.totalSessions, 15);
  assert.equal(first.sessions.length, 13);
  assert.ok(first.sessions.some((row: { sessionId: string }) => row.sessionId === 'child-14'));
  assert.ok(!first.sessions.some((row: { sessionId: string }) => row.sessionId === 'child-13'));
  const last = (await (await app.request(route + '&page=2')).json()).data;
  assert.deepEqual(last.sessions.map((row: { sessionId: string }) => row.sessionId), ['root-0', 'child-13']);
  const filtered = (await (await app.request(route + '&q=child-')).json()).data;
  assert.equal(filtered.pagination.totalRoots, 2, 'a matching child becomes a root when its parent is filtered out');
  const detail = (await (await app.request(`/functions/tud-session-detail?${scope}&source=codex&sessionId=root-0`)).json()).data.session;
  assert.equal(detail.insights.descendantCount, 1);
  assert.equal(detail.insights.combinedTokens, 24);
  assert.equal(detail.insights.relatedUsage[0].sessionId, 'child-13');
  const child = (await (await app.request(`/functions/tud-session-detail?${scope}&source=codex&sessionId=child-13`)).json()).data.session;
  assert.equal(child.insights.orphan, false);
});

test('summary identities use cached naming metadata outside the window and refresh after metadata-only changes', async t => {
  const { app, dataDir } = await fixture(t);
  const sessionId = 'named-agent', input = join(dataDir, 'named-agent.jsonl');
  const records = [
    { type: 'session_meta', timestamp: '2026-10-15T03:00:00Z', payload: { id: sessionId, source: { subagent: { thread_spawn: { parent_thread_id: 'parent', agent_nickname: 'Ada', agent_role: 'explorer' } } } } },
    { type: 'turn_context', timestamp: '2026-10-16T03:00:00Z', payload: { cwd: 'C:/fixture' } },
    { type: 'event_msg', timestamp: '2026-10-16T04:00:00Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10, output_tokens: 2 } } } },
  ];
  const discovered = { complete: true, inputs: [{ path: input, sessionId, kind: 'jsonl' as const }] };
  const sync = async () => {
    await writeFile(input, records.map(row => JSON.stringify(row)).join('\n') + '\n');
    await syncSessionSource(dataDir, 'codex', discovered);
  };
  const list = async () => (await (await app.request(`/functions/tud-session-list?${scope}&sources=codex`)).json()).data.sessions[0];
  await sync();
  const first = await list();
  assert.equal(first.relation.agentNickname, 'Ada');
  assert.equal(first.relation.agentRole, 'explorer');
  assert.equal(first.insights, undefined, 'identity does not require full detail enrichment');
  assert.equal(first.models, undefined);
  records[0]!.payload.source!.subagent.thread_spawn.agent_nickname = 'Grace';
  await sync();
  const updated = await list();
  assert.equal(updated.relation.agentNickname, 'Grace');
  assert.equal(updated.tokens, first.tokens, 'metadata-only updates retain usage');
  const searched = (await (await app.request(`/functions/tud-session-list?${scope}&sources=codex&q=Grace`)).json()).data;
  assert.equal(searched.sessions[0]?.sessionId, sessionId, 'the displayed nickname remains searchable');
});

test('on-demand details retain detected relationship conflicts even when only one cycle member is requested', async t => {
  const { app, dataDir } = await fixture(t);
  const inputs = [];
  for (const [sessionId, parent] of [['cycle-a', 'cycle-b'], ['cycle-b', 'cycle-a']]) {
    const path = join(dataDir, sessionId! + '.jsonl');
    await writeFile(path, [
      { type: 'session_meta', timestamp: '2026-10-16T03:00:00Z', payload: { id: sessionId, source: { subagent: { thread_spawn: { parent_thread_id: parent } } } } },
      { type: 'event_msg', timestamp: '2026-10-16T04:00:00Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10, output_tokens: 2 } } } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    inputs.push({ path, sessionId: sessionId!, kind: 'jsonl' as const });
  }
  await syncSessionSource(dataDir, 'codex', { complete: true, inputs });
  const detail = (await (await app.request(`/functions/tud-session-detail?${scope}&source=codex&sessionId=cycle-a`)).json()).data.session;
  assert.equal(detail.insights.relationConflict, true);
  assert.equal(detail.insights.descendantCount, 0);
});

test('a bucket update during history loading cannot cache old totals under the new revision', async t => {
  const { dataDir, bucketStore } = await fixture(t);
  bucketStore.apply([{ source: 'claude', model: 'fixture', project: 'fixture', hour_start: '2026-10-16T04:00:00Z', input_tokens: 500, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 500, conversation_count: 1 }]);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  let first = true;
  const queries = new SessionQueryService({ dataDir, bucketStore, getConfig: () => ({ statsSince: '2026-01-01T00:00:00Z' } as TudConfig) }, async (...args) => {
    const history = await readSessionHistory(...args);
    if (first) { first = false; entered(); await gate; }
    return history;
  });
  const query = { days: 7, bounds: { fromDate: '2026-10-16', toDate: '2026-10-16' } };
  const pending = queries.list(query, {});
  await started;
  bucketStore.apply([{ source: 'claude', model: 'fixture', project: 'fixture', hour_start: '2026-10-16T04:00:00Z', input_tokens: 1000, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 1000, conversation_count: 1 }]);
  release();
  await pending;
  assert.equal((await queries.list(query, {})).totalTokens, 1000);
});

test('on-demand details preserve all-source and explicitly scoped list denominators', async t => {
  const { app, bucketStore } = await fixture(t);
  bucketStore.apply(['claude', 'codex'].map(source => ({ source, model: 'fixture', project: 'fixture', hour_start: '2026-10-16T04:00:00Z', input_tokens: 1000, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 1000, conversation_count: 1 })));
  const all = (await (await app.request(`/functions/tud-session-list?${scope}&sort=tokens&direction=ascending`)).json()).data;
  assert.equal(all.sessions[0].sharePercent, 0.1);
  const detail = (await (await app.request(`/functions/tud-session-detail?${scope}&source=claude&sessionId=s00`)).json()).data.session;
  assert.equal(detail.sharePercent, 0.1);
  const scoped = (await (await app.request(`/functions/tud-session-detail?${scope}&sources=claude&source=claude&sessionId=s00`)).json()).data.session;
  assert.equal(scoped.sharePercent, 0.2);
});

test('fork details discard copied activity evidence exactly as the full-history API does', async t => {
  const { app, dataDir } = await fixture(t);
  const inputs = [];
  for (const sessionId of ['fork-parent', 'fork-child']) {
    const child = sessionId === 'fork-child', path = join(dataDir, sessionId + '.jsonl');
    await writeFile(path, [
      { type: 'session_meta', timestamp: '2026-10-16T03:00:00Z', payload: { id: sessionId, ...(child ? { forked_from_id: 'fork-parent' } : {}) } },
      { type: 'response_item', timestamp: '2026-10-16T04:00:00Z', payload: { type: 'function_call', name: 'functions.apply_patch', call_id: 'shared-call' } },
      ...(child ? [{ type: 'response_item', timestamp: '2026-10-16T04:01:00Z', payload: { type: 'function_call', name: 'functions.apply_patch', call_id: 'new-call' } }] : []),
      { type: 'event_msg', timestamp: '2026-10-16T04:02:00Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: child ? 20 : 10, output_tokens: 2 } } } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    inputs.push({ path, sessionId, kind: 'jsonl' as const });
  }
  await syncSessionSource(dataDir, 'codex', { complete: true, inputs });
  const full = (await (await app.request(`/functions/tud-session-activity?${scope}&sources=codex`)).json()).data.sessions.find((row: { sessionId: string }) => row.sessionId === 'fork-child');
  assert.equal(full.insights.signals.toolCalls, 1);
  const detail = (await (await app.request(`/functions/tud-session-detail?${scope}&source=codex&sessionId=fork-child`)).json()).data.session;
  assert.equal(detail.insights.signals.toolCalls, 1);
});

test('warm and concurrent full queries share enrichment without exposing cached rows to mutation', async t => {
  const { dataDir, bucketStore } = await fixture(t);
  const history = await readSessionHistory(dataDir, ['claude']);
  let examinations = 0;
  const evidence = history.evidence.map(event => new Proxy(event, {
    get(target, key, receiver) { if (key === 'kind') examinations++; return Reflect.get(target, key, receiver); },
  }));
  const queries = new SessionQueryService({ dataDir, bucketStore, getConfig: () => ({ statsSince: '2026-01-01T00:00:00Z' } as TudConfig) }, async () => ({ ...history, evidence }));
  const query = { days: 7, bounds: { fromDate: '2026-10-16', toDate: '2026-10-16' } };
  const first = await queries.full(query);
  const initial = examinations;
  assert.ok(initial > 0);
  first.sessions[0]!.models![0]!.tokens = 999999;
  first.sessions[0]!.insights!.relatedUsage = [];
  first.sessions.splice(1);
  const [a, b] = await Promise.all([queries.full(query), queries.full(query)]);
  assert.equal(a.sessions.length, 27);
  assert.ok(a.sessions[0]!.models![0]!.tokens < 999999, 'response mutation must not overwrite the cached model rows');
  assert.equal(examinations, initial, 'unchanged history must not be enriched again');
  assert.deepEqual(a, b);
});

test('simultaneous range loads share their history read and a later session write is still observed', async t => {
  const { dataDir, bucketStore, input, events, discovered } = await fixture(t);
  let reads = 0;
  const queries = new SessionQueryService({ dataDir, bucketStore, getConfig: () => ({ statsSince: '2026-01-01T00:00:00Z' } as TudConfig) }, async (...args) => {
    reads++; return readSessionHistory(...args);
  });
  const query = { days: 7, bounds: { fromDate: '2026-10-16', toDate: '2026-10-16' } };
  const [a, b] = await Promise.all([queries.full(query), queries.full(query)]);
  assert.equal(reads, 1);
  assert.deepEqual(a, b);
  events[0] = { ...events[0], message: { id: 'm0', model: 'model-b', usage: { input_tokens: 999, output_tokens: 1 } } } as typeof events[number];
  await writeFile(input, events.map(row => JSON.stringify(row)).join('\n') + '\n');
  await syncSessionSource(dataDir, 'claude', discovered);
  const updated = await queries.full(query);
  assert.equal(updated.sessions.find(row => row.sessionId === 's00')!.tokens, 1000);
});

test('cached hydration retains descendant titles and follows current title and pricing metadata', async t => {
  const { dataDir, bucketStore } = await fixture(t);
  const history = await readSessionHistory(dataDir, ['claude']);
  history.evidence.push({ source: 'claude', sessionId: 's01', id: 'parent', kind: 'metadata', timestamp: '2026-10-16T03:00:00Z', parentId: 's00', relationKind: 'subagent' });
  const queries = new SessionQueryService({ dataDir, bucketStore, getConfig: () => ({ statsSince: '2026-01-01T00:00:00Z' } as TudConfig) }, async () => history);
  const query = { days: 7, bounds: { fromDate: '2026-10-16', toDate: '2026-10-16' } };
  const original = getPricingSnapshot(); t.after(() => applyPricingSnapshot(original));
  applyPricingSnapshot({ builtin: { exact: { 'model-a': { input: 1, output: 1 }, 'model-b': { input: 1, output: 1 } } }, overlay: null });
  const first = await queries.full(query);
  const parent = first.sessions.find(row => row.sessionId === 's00')!;
  assert.equal(parent.insights!.relatedUsage![0]!.sessionTitle, 'Session 1');
  const oldCost = parent.costUsd!;
  history.titles.set(JSON.stringify(['claude', 's01']), { title: 'Renamed child', priority: 2 });
  assert.equal((await queries.full(query)).sessions.find(row => row.sessionId === 's00')!.insights!.relatedUsage![0]!.sessionTitle, 'Renamed child');
  history.titles.delete(JSON.stringify(['claude', 's01']));
  const untitled = await queries.full(query);
  assert.equal(untitled.sessions.find(row => row.sessionId === 's01')!.sessionTitle, undefined);
  assert.equal(untitled.sessions.find(row => row.sessionId === 's00')!.insights!.relatedUsage![0]!.sessionTitle, undefined);
  applyPricingSnapshot({ builtin: { exact: { 'model-a': { input: 2, output: 2 }, 'model-b': { input: 2, output: 2 } } }, overlay: null });
  assert.equal((await queries.full(query)).sessions.find(row => row.sessionId === 's00')!.costUsd, oldCost * 2);
});

test('a superseded history read retries within the shared pending query', { timeout: 5000 }, async t => {
  const { dataDir, bucketStore, input, events, discovered } = await fixture(t);
  let release!: () => void, entered!: () => void, reads = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const queries = new SessionQueryService({ dataDir, bucketStore, getConfig: () => ({ statsSince: '2026-01-01T00:00:00Z' } as TudConfig) }, async (...args) => {
    const history = await readSessionHistory(...args);
    if (++reads === 1) { entered(); await gate; }
    return history;
  });
  const query = { days: 7, bounds: { fromDate: '2026-10-16', toDate: '2026-10-16' } };
  const a = queries.full(query), b = queries.full(query);
  await started;
  events[0] = { ...events[0], message: { id: 'm0', model: 'model-b', usage: { input_tokens: 999, output_tokens: 1 } } } as typeof events[number];
  await writeFile(input, events.map(row => JSON.stringify(row)).join('\n') + '\n');
  await syncSessionSource(dataDir, 'claude', discovered);
  release();
  const results = await Promise.all([a, b]);
  assert.equal(reads, 2, 'concurrent callers share the retry instead of waiting on their own pending Promise');
  for (const result of results) assert.equal(result.sessions.find(row => row.sessionId === 's00')!.tokens, 1000);
});

test('source deletion retires every overlapping history while unrelated sources stay reusable', async t => {
  const { dataDir } = await fixture(t);
  await syncSessionSource(dataDir, 'codex', { complete: true, inputs: [] });
  const all = await readSessionHistory(dataDir, []);
  const claude = await readSessionHistory(dataDir, [], { sources: ['claude'] });
  const codex = await readSessionHistory(dataDir, [], { sources: ['codex'] });
  await unlink(join(dataDir, 'sessions', 'claude.json'));
  const next = await readSessionHistory(dataDir, []);
  assert.equal(next.observations.length, 0);
  assert.equal(isSessionHistoryCurrent(all), false);
  assert.equal(isSessionHistoryCurrent(claude), false);
  assert.equal(isSessionHistoryCurrent(codex), true);
  assert.equal((await readSessionHistory(dataDir, [], { sources: ['codex'] })).observations, codex.observations);
});

test('corrupt source updates retire old histories and a repaired snapshot is readable', async t => {
  const { dataDir } = await fixture(t);
  const path = join(dataDir, 'sessions', 'claude.json'), contents = await readFile(path, 'utf8');
  const previous = await readSessionHistory(dataDir, ['claude']);
  await writeFile(path, '{invalid');
  const missing = await readSessionHistory(dataDir, ['claude']);
  assert.equal(isSessionHistoryCurrent(previous), false);
  assert.deepEqual(missing.missingSources, ['claude']);
  await writeFile(path, contents);
  assert.equal((await readSessionHistory(dataDir, ['claude'])).observations.length, 27);
});

test('more sources than cache capacity can still complete a query', { timeout: 5000 }, async t => {
  const { dataDir, bucketStore } = await fixture(t);
  for (let i = 0; i < 65; i++) {
    const source = 'source-' + String.fromCharCode(97 + Math.floor(i / 26), 97 + i % 26);
    await writeFile(join(dataDir, 'sessions', source + '.json'), JSON.stringify({ version: 12, source, complete: true, files: {} }));
  }
  const queries = new SessionQueryService({ dataDir, bucketStore, getConfig: () => ({ statsSince: '2026-01-01T00:00:00Z' } as TudConfig) }, readSessionHistory);
  const query = { days: 7, bounds: { fromDate: '2026-10-16', toDate: '2026-10-16' } };
  assert.equal((await queries.list(query, {})).pagination.totalSessions, 27);
  assert.equal((await queries.list(query, {})).pagination.totalSessions, 27);
});

test('a collection-start change during history loading rebuilds the selected window', async t => {
  const { dataDir, bucketStore } = await fixture(t);
  const config = { statsSince: '2026-01-01T00:00:00Z' } as TudConfig;
  let release!: () => void, entered!: () => void, first = true;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const queries = new SessionQueryService({ dataDir, bucketStore, getConfig: () => config }, async (...args) => {
    const history = await readSessionHistory(...args);
    if (first) { first = false; entered(); await gate; }
    return history;
  });
  const pending = queries.full({ days: 7, bounds: { fromDate: '2026-10-16', toDate: '2026-10-16' } });
  await started;
  config.statsSince = '2026-10-17T00:00:00Z';
  release();
  const result = await pending;
  assert.equal(result.range?.fromDate, '2026-10-17');
  assert.equal(result.sessions.length, 0);
});

test('exhausted snapshot retries return a JSON error and the next stable request recovers', async t => {
  const { dataDir, bucketStore } = await fixture(t);
  let changing = true, revision = 0;
  t.mock.method(bucketStore, 'getRevision', () => changing ? ++revision : revision);
  const app = createLocalApiApp({ dataDir, bucketStore, getConfig: () => ({ statsSince: '2026-01-01T00:00:00Z' } as TudConfig) });
  const failed = await app.request(`/functions/tud-session-list?${scope}`);
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { success: false, message: 'SESSION_HISTORY_CHANGED', data: null });
  changing = false;
  const recovered = await app.request(`/functions/tud-session-list?${scope}`);
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).data.pagination.totalSessions, 27);
});

test('pagination reuses only the matching bucket summary and still revalidates session history', async t => {
  const { dataDir, bucketStore } = await fixture(t);
  const row = { source: 'claude', model: 'fixture', project: 'fixture', hour_start: '2026-10-16T04:00:00Z', input_tokens: 1000, output_tokens: 0,
    cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 1000, conversation_count: 1 };
  bucketStore.apply([row, { ...row, source: 'codex', hour_start: '2026-10-16T05:00:00Z' }]);
  const scans = t.mock.method(bucketStore, 'getRows');
  let historyReads = 0;
  const service = new SessionQueryService({ dataDir, bucketStore, getConfig: () => ({ statsSince: '2026-01-01T00:00:00Z' } as TudConfig) },
    async (...args) => { historyReads++; return readSessionHistory(...args); });
  const query = { days: 7, bounds: { fromDate: '2026-10-16', toDate: '2026-10-16' } };
  assert.equal((await service.list(query, {})).totalTokens, 2000);
  await service.list(query, { page: 2, sort: 'tokens' });
  assert.equal(historyReads, 2);
  assert.equal(scans.mock.callCount(), 1);
  assert.equal((await service.list({ ...query, sources: ['claude'] }, {})).totalTokens, 1000);
  assert.equal((await service.list({ ...query, bounds: { ...query.bounds, fromTime: '2026-10-16T04:30:00Z', toTime: '2026-10-16T05:30:00Z' } }, {})).totalTokens, 1000);
  assert.equal(scans.mock.callCount(), 3);
  bucketStore.apply([{ ...row, input_tokens: 5000, total_tokens: 5000 }]);
  assert.equal((await service.list(query, {})).totalTokens, 6000);
  assert.equal(scans.mock.callCount(), 4);
});

test('a page without title search resolves only visible names, while search still sees all titles', async t => {
  const { dataDir, bucketStore } = await fixture(t);
  const history = await readSessionHistory(dataDir, ['claude']);
  const reads = t.mock.method(history.titles, 'get');
  const service = new SessionQueryService({ dataDir, bucketStore, getConfig: () => ({ statsSince: '2026-01-01T00:00:00Z' } as TudConfig),
    demo: { referenceTime: '2026-10-17T00:00:00Z' } as import('../src/demo/types.js').DemoSnapshot }, async () => history);
  const query = { days: 7, bounds: { fromDate: '2026-10-16', toDate: '2026-10-16' } };
  const page = await service.list(query, { page: 2, pageSize: 12 });
  assert.equal(page.sessions[0]?.sessionTitle, 'Session 14');
  assert.equal(reads.mock.callCount(), 12);
  const results = await service.list(query, { q: 'Session 0' });
  assert.deepEqual(results.sessions.map(row => row.sessionId), ['s00']);
});

test('a deep dispatch chain walks each parent a bounded number of times and keeps cycles visible', async () => {
  const { sessionTree } = await import('../src/session-list.js');
  let reads = 0;
  const rows = Array.from({ length: 500 }, (_, i) => ({ source: 'claude', sessionId: String(i),
    relation: { get parentId() { reads++; return i ? String(i - 1) : null; }, relationConflict: false, relationKind: 'subagent' } }));
  const { roots, children } = sessionTree(rows as unknown as import('../src/session-observation.js').SessionActivity[]);
  assert.equal(roots.length, 1);
  assert.equal(children.size, 499);
  assert.ok(reads < rows.length * 10, 'parent relationships were re-traversed for each descendant');
  const cycle = rows.slice(0, 3);
  cycle[0] = { ...cycle[0]!, relation: { ...cycle[0]!.relation, parentId: '1' } };
  assert.equal(sessionTree(cycle as unknown as import('../src/session-observation.js').SessionActivity[]).roots.length, 3);
});

test('task endpoint is local, paged, and picks up review changes without resync', async t => {
  const { app, dataDir } = await fixture(t);
  const notesPath = join(dataDir, 'analysis-notes.json');
  const monthlyUsd = { ['codex:' + 'a'.repeat(64)]: 20 };
  await writeFile(notesPath, JSON.stringify({ version: 1, revision: 3, tasks: [], monthlyUsd }));
  const base = 'http://127.0.0.1/functions/tud-';
  const url = base + 'tasks?' + scope;
  const api = base + 'analysis-notes';
  assert.equal((await app.request(base + 'subscription-usage')).status, 404);
  assert.equal((await app.request(url + '&page=0')).status, 400);
  assert.equal((await app.request(url + '&sort=cost&sort=recent')).status, 400);
  assert.equal((await app.request(url, { headers: { Origin: 'https://foreign.example' } })).status, 403);
  assert.equal((await app.request(api.replace('127.0.0.1', 'foreign.example'))).status, 403);
  const view = async () => (await (await app.request(url)).json() as { data: import('../src/task-analysis.js').TaskReport }).data;
  const before = await view();
  assert.equal(before.total, 27); assert.equal(before.tasks.length, 12);
  const members = before.tasks.slice(0, 2).map(task => task.members[0].ref);
  const { data } = await (await app.request(api)).json() as { data: { token: string } };
  assert.deepEqual(data, { token: data.token, revision: 3 });
  const post = (change: object, token = data.token) => app.request(api, { method: 'POST', headers: {
    'Content-Type': 'application/json', 'X-Quotern-Analysis': token }, body: JSON.stringify(change) });
  const review = { id: '', name: 'Tracking', members, commits: ['0123456'], tests: 'passed', acceptance: 'unknown', rework: null };
  const change = { action: 'task', review, revision: before.revision };
  assert.equal((await post(change, 'wrong')).status, 403);
  assert.equal((await post({ ...change, review: { ...review, members: [members[0], members[0]] } })).status, 400);
  const results = await Promise.all([post(change), post(change)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const saved = await results.find(r => r.ok)!.json() as { data: unknown };
  assert.deepEqual(saved.data, { token: data.token, revision: 4 });
  const after = await view();
  assert.equal(after.total, 26);
  const task = after.tasks.find(row => row.review)!;
  assert.equal(task.review?.name, 'Tracking'); assert.equal(task.members.length, 2);
  const price = { action: 'price', account: 'codex:' + 'a'.repeat(64), usd: 0, revision: after.revision };
  assert.equal((await post(price)).status, 400);
  assert.equal((await post({ action: 'ungroup', id: task.id, revision: after.revision })).status, 200);
  assert.equal((await view()).total, 27);
  assert.equal((await post({ action: 'ungroup', id: task.id, revision: after.revision + 1 })).status, 409);
  assert.deepEqual(JSON.parse(await readFile(notesPath, 'utf8')), { version: 1, revision: 5, tasks: [], monthlyUsd });
});

test('collected shell evidence links to its call, backfills an old snapshot once and preserves usage', async t => {
  const { dataDir, input, app, discovered, events } = await fixture(t);
  const sessionId = 's00';
  const commands = [['git commit -m private-subject', '[main 12abc34] private-subject'], ['npm test', { exit_code: 0, stdout: 'private-output' }]];
  const records = commands.flatMap(([command, content], i) => [
    { sessionId, type: 'assistant', timestamp: '2026-10-16T04:01:00Z', message: { content: [{ type: 'tool_use', name: 'Bash', id: 'id' + i, input: { command } }] } },
    { sessionId, type: 'user', timestamp: '2026-10-16T04:01:30Z', message: { content: [{ type: 'tool_result', tool_use_id: 'id' + i, content }] } },
  ]);
  await writeFile(input, [...events, ...records].map(row => JSON.stringify(row)).join('\n') + '\n');
  await syncSessionSource(dataDir, 'claude', discovered);
  const path = join(dataDir, 'sessions', 'claude.json');
  const original = await readFile(path, 'utf8');
  assert.doesNotMatch(original, /private-(subject|output)/);
  const old = JSON.parse(original, (key, value) => ['commandRevision', 'commandKind', 'exitCode', 'commit'].includes(key) ? undefined : value);
  await writeFile(path, JSON.stringify(old));
  assert.equal(await syncSessionSource(dataDir, 'claude', discovered), true);
  assert.equal(await syncSessionSource(dataDir, 'claude', discovered), false);
  const response = await app.request('http://localhost/functions/tud-tasks?' + scope + '&q=12abc34');
  const { data } = await response.json() as { data: import('../src/task-analysis.js').TaskReport };
  assert.equal(data.total, 1);
  const member = data.tasks[0].members[0];
  assert.equal(member.tokens, 2);
  assert.deepEqual(member.commits, ['12abc34']);
  assert.deepEqual(member.tests, [{ at: '2026-10-16T04:01:30.000Z', passed: true }]);
});
