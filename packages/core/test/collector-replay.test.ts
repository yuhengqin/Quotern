import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseCommandCodeIncremental } from '../src/parsers/command-code.js';
import { resetCursorsCache } from '../src/queue/index.js';
import { syncClaude, syncCodex, syncCommandCode, syncGemini } from '../src/sync/index.js';
import { readUsageTrace } from '../src/usage-history.js';
import { readSessionHistory, syncSessionSource } from '../src/session-collector.js';
import { prepareSessionObservations } from '../src/session-observation.js';
import { usageSessionReference } from '../src/account-reference.js';
import { validateBackupSessions } from '../src/backup-validation.js';

const cases = [
  ['command-code', '.commandcode/projects/test/session.jsonl', syncCommandCode, 28],
  ['claude', '.claude/projects/demo/session.jsonl', syncClaude, 17],
  ['codex', '.codex/sessions/rollout-synthetic-session.jsonl', syncCodex, 510],
  ['gemini', '.gemini/tmp/demo/chats/session-1.jsonl', syncGemini, 15],
] as const;

async function isolate(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'quotern-replay-'));
  const env: Record<string, string> = { HOME: home, USERPROFILE: home, APPDATA: join(home, 'appdata'),
    XDG_CONFIG_HOME: join(home, '.config'), CLAUDE_CONFIG_DIR: join(home, '.claude'), GEMINI_HOME: join(home, '.gemini'),
    CODEX_HOME: join(home, '.codex'), AI_USAGE_CODEX_HOME: join(home, '.codex') };
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  });
  return home;
}

for (const [source, path, sync, expected] of cases) {
  test(`replay ${source} through sync after partial writes and cursor reloads`, async t => {
    const home = await isolate(t);
    const file = join(home, path);
    await mkdir(dirname(file), { recursive: true });
    const text = await readFile(new URL(`../../test/fixtures/usage-replay/${source}.jsonl`, import.meta.url), 'utf8');
    async function run(mode: 'incremental' | 'whole') {
      const dataDir = join(home, mode);
      const config = { dataDir, hostname: 'fixture', deviceId: 'fixture', statsSince: '2026-06-01T00:00:00.000Z' };
      await mkdir(dataDir);
      await writeFile(join(dataDir, 'config.json'), JSON.stringify(config));
      await writeFile(file, '');
      const poll = async () => {
        resetCursorsCache(dataDir);
        const result = await sync(dataDir, config);
        assert.equal(result.error, undefined);
        if (source === 'codex' || source === 'claude') {
          await syncSessionSource(dataDir, source, { complete: true, inputs: [{ path: file, sessionId: 'fallback', kind: 'jsonl' }] });
        }
        return result;
      };
      if (mode === 'incremental') {
        for (const line of text.trimEnd().split('\n')) {
          const cut = Math.floor(line.length / 2);
          await appendFile(file, line.slice(0, cut));
          assert.equal((await poll()).bucketsWritten, 0, 'partial record must be retried');
          await appendFile(file, line.slice(cut) + '\n');
          await poll();
        }
      } else {
        await writeFile(file, text);
        await poll();
      }
      assert.equal((await poll()).bucketsWritten, 0, 'unchanged file must not be re-billed');
      resetCursorsCache(dataDir);
      const trace = await readUsageTrace(dataDir, { all: true }, { now: new Date('2026-06-12T00:00:00Z') });
      assert.deepEqual(trace.issues.examples, []);
      assert.equal(trace.summary.tokens, expected, mode);
      assert.doesNotMatch(JSON.stringify(trace), /synthetic-|\/work\/|quotern-replay-/);
      const events = trace.records.flatMap(row => row.events);
      assert.equal(events.reduce((sum, event) => sum + event.tokens, 0), expected);
      assert.equal(events[0]?.project, 'replay-project');
      if (source === 'command-code') {
        assert.equal(events.length, 1, 'all streaming deltas belong to the first time bucket');
        assert.equal(events[0]?.parts.cached_input_tokens, 7);
        assert.equal(events[0]?.parts.output_tokens, 10);
      }
      if (source === 'codex') {
        assert.equal(trace.attribution.withAccountTokens, expected);
        assert.equal(events.find(event => event.kind === 'compaction')?.tokens, 330);
      }
      if (source === 'claude') {
        assert.equal(trace.attribution.withSessionTokens, expected);
        assert.equal(events[0]?.cacheWrite1hTokens, 2);
      }
      if (source === 'codex' || source === 'claude') {
        const snapshot = JSON.parse(await readFile(join(dataDir, 'sessions', source + '.json'), 'utf8'));
        validateBackupSessions(snapshot, source);
        const history = await readSessionHistory(dataDir, [source]);
        const rows = prepareSessionObservations(history.observations).events.filter(row => row.usageKnown);
        assert.equal(rows.reduce((sum, row) => sum + row.tokens, 0), expected, 'session and usage totals must agree');
        assert.equal(rows.length, events.length);
        for (const row of rows) {
          const fact = row.pricingFact!;
          const event = events.find(candidate => candidate.evidenceRef === fact.id);
          assert.ok(event, 'each priced observation must identify its original usage event');
          assert.equal(Date.parse(row.timestamp), Date.parse(event.timestamp!));
          assert.equal(Date.parse(fact.timestamp), Date.parse(event.timestamp!));
          assert.equal(event.model, row.model);
          assert.equal(event.sessionRef, usageSessionReference(source, row.sessionId));
          assert.equal(event.accountRef, row.billing.accountRef);
          assert.equal(event.sessionRef, fact.sessionRef);
          assert.equal(event.accountRef, fact.accountRef ?? null);
          assert.equal(event.serviceTier, fact.serviceTier);
          assert.equal(event.cacheWrite1hTokens, fact.cacheWrite1hTokens);
          assert.equal(event.kind === 'compaction', fact.meterKind === 'compaction');
          assert.equal(event.requestRef !== null, row.requestKnown);
          assert.deepEqual(event.parts, row.tokenParts);
        }
      }
      return { events, summary: trace.summary };
    }
    assert.deepEqual(await run('incremental'), await run('whole'));
  });
}

test('old session projections are upgraded per available file, including a log that reappears later', async t => {
  const home = await isolate(t);
  const dataDir = join(home, 'cache');
  const inputs = ['a', 'b'].map(sessionId => ({ path: join(home, sessionId + '.jsonl'), sessionId, kind: 'jsonl' as const }));
  const path = join(dataDir, 'sessions/codex.json');
  for (const input of inputs) {
    await writeFile(input.path, [
      { type: 'session_meta', payload: { id: input.sessionId } },
      { type: 'event_msg', timestamp: '2026-06-09T10:00:02Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 7 } } } },
    ].map(row => JSON.stringify(row) + '\n').join(''));
  }
  const sync = (available: typeof inputs) => syncSessionSource(dataDir, 'codex', { complete: true, inputs: available });
  await sync(inputs);
  const legacy = JSON.parse(await readFile(path, 'utf8'));
  for (const input of inputs) {
    const file = legacy.files[input.path];
    delete file.usageRevision;
    file.observations = {};
    file.context = { sessionId: input.sessionId, observationTotal: { input_tokens: 7 } };
  }
  validateBackupSessions(legacy, 'codex');
  await writeFile(path, JSON.stringify(legacy));
  assert.equal(await sync(inputs.slice(0, 1)), true);
  assert.equal((await readSessionHistory(dataDir, ['codex'])).observations.length, 1);
  assert.equal(await sync(inputs), true);
  assert.equal(await sync(inputs), false);
  assert.equal((await readSessionHistory(dataDir, ['codex'])).observations.reduce((n, row) => n + row.tokens, 0), 14);
  const restored = JSON.parse(await readFile(path, 'utf8'));
  validateBackupSessions(restored, 'codex');
  const context = restored.files[inputs[0]!.path].context;
  context.observationCodexOrdinal = -1;
  assert.throws(() => validateBackupSessions(restored, 'codex'), /invalid stored structure/);
  context.observationCodexOrdinal = 1;
  context.observationCodexTotals = { 'model:unknown': { input_tokens: '7' } };
  assert.throws(() => validateBackupSessions(restored, 'codex'), /invalid stored structure/);
});

test('Command Code upgrades legacy dedup keys and accepts identifiers matching object properties', async t => {
  const home = await isolate(t);
  const file = join(home, '.commandcode/projects/demo/session.jsonl');
  await mkdir(dirname(file), { recursive: true });
  const line = (id: string, outputTokens: number) => JSON.stringify({ type: 'message', timestamp: '2026-06-09T10:00:00Z',
    message: { id, role: 'assistant', model: 'model-a' }, usage: { inputTokens: 5, outputTokens } }) + '\n';
  await writeFile(file, line('already-seen', 3) + line('__proto__', 2) + line('constructor', 4));
  const since = '2026-06-01T00:00:00Z';
  const first = await parseCommandCodeIncremental({ commandCode: { files: {}, seenHashes: ['already-seen'] } }, since);
  assert.equal(first.result.buckets[0]?.total_tokens, 16);
  await appendFile(file, line('already-seen', 5) + line('__proto__', 2) + line('constructor', 4));
  const second = await parseCommandCodeIncremental(JSON.parse(JSON.stringify(first.cursors)), since);
  assert.equal(second.result.buckets[0]?.total_tokens, 2);
  assert.equal(second.result.buckets[0]?.conversation_count, 0);
});

const sonnet = 'claude-sonnet-4-5';
const creation1h = { ephemeral_1h_input_tokens: 5000 };
function claudePiece(second: number, model: string | undefined, output: number,
  cache?: Record<string, number>, id = 'm', extra: Record<string, number> = {}) {
  return JSON.stringify({ sessionId: 's', requestId: 'r-' + id, type: 'assistant',
    timestamp: '2026-12-09T10:29:' + String(second).padStart(2, '0') + 'Z',
    message: { id, model, usage: { input_tokens: 100, output_tokens: output, cache_creation: cache, ...extra } },
  }) + '\n';
}

async function streamClaude(home: string, lines: string[], incremental: boolean, legacyCursor = false) {
  const dir = await mkdtemp(join(home, 'data-')), file = join(home, '.claude/projects/test/stream.jsonl');
  const config = { dataDir: dir, hostname: 'fixture', deviceId: 'test', statsSince: '2026-12-01T00:00:00Z' };
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, '');
  await writeFile(join(dir, 'config.json'), JSON.stringify(config));
  const scan = async () => {
    resetCursorsCache(dir);
    const result = await syncClaude(dir, config);
    assert.equal(result.error, undefined);
    await syncSessionSource(dir, 'claude');
    return result;
  };
  for (const chunk of incremental ? lines : [lines.join('')]) {
    await appendFile(file, chunk);
    await scan();
    if (legacyCursor) {
      const path = join(dir, 'cursors.json');
      const cursors = JSON.parse(await readFile(path, 'utf8'));
      for (const entry of Object.values(cursors.claude.seenUsage) as { model?: string }[]) delete entry.model;
      await writeFile(path, JSON.stringify(cursors));
    }
  }
  assert.equal((await scan()).bucketsWritten, 0);
  const trace = await readUsageTrace(dir, { all: true }, { now: new Date('2026-12-12T00:00:00Z') });
  assert.deepEqual(trace.issues.examples, []);
  const history = await readSessionHistory(dir, ['claude']);
  const events = trace.records.flatMap(row => row.events).filter(event => event.tokens > 0);
  const rows = prepareSessionObservations(history.observations).events.filter(row => row.usageKnown);
  assert.equal(rows.length, events.length);
  for (const event of events) {
    const row = rows.find(row => row.pricingFact?.id === event.evidenceRef);
    assert.ok(row);
    assert.equal(row.model, event.model);
    assert.deepEqual(row.tokenParts, event.parts);
    assert.equal(row.pricingFact?.cacheWrite1hTokens, event.cacheWrite1hTokens);
    assert.equal(row.pricingFact?.cacheWrite5mTokens, event.cacheWrite5mTokens);
  }
  return { summary: trace.summary, events: events.sort((a, b) => a.model.localeCompare(b.model)), rows };
}

test('Claude retains the request model when a later streaming fragment omits it', async t => {
  const home = await isolate(t);
  const lines = [claudePiece(2, sonnet, 2, creation1h), claudePiece(3, undefined, 6)];
  for (const incremental of [false, true]) {
    const { summary, events, rows } = await streamClaude(home, lines, incremental);
    assert.equal(summary.tokens, 5106);
    assert.equal(summary.knownCostUsd, 0.03039);
    assert.equal(events[0]?.model, sonnet);
    assert.equal(rows[0]?.costUsd, 0.03039);
  }
});

test('Claude attributes a later model even if no measured tokens grew', async t => {
  const home = await isolate(t);
  for (const output of [2, 6]) {
    const lines = [claudePiece(2, undefined, 2, creation1h), claudePiece(3, sonnet, output)];
    for (const incremental of [false, true]) {
      const { summary, events, rows } = await streamClaude(home, lines, incremental);
      assert.equal(summary.tokens, 5100 + output);
      assert.equal(summary.knownCostUsd, output === 2 ? 0.03033 : 0.03039);
      assert.equal(events[0]?.model, sonnet);
      assert.equal(rows[0]?.costUsd, summary.knownCostUsd);
    }
  }
});

test('Claude model updates only move the matching request across a mixed bucket', async t => {
  const home = await isolate(t);
  const a = claudePiece(1, 'claude-opus-4-5', 7000, undefined, 'other');
  const b = claudePiece(2, undefined, 2, creation1h);
  const c = claudePiece(3, sonnet, 6);
  for (const lines of [[a, b, c], [b, a, c], [claudePiece(2, sonnet, 2, creation1h), a, claudePiece(3, undefined, 6)]]) {
    for (const incremental of [false, true]) {
      const { summary, events } = await streamClaude(home, lines, incremental);
      assert.equal(summary.tokens, 12206);
      assert.equal(summary.localMetrics?.requestCount, 2);
      assert.deepEqual(events.map(event => [event.model, event.tokens]), [['claude-opus-4-5', 7100], [sonnet, 5106]]);
    }
  }
});

test('Claude updates one of two unknown requests and resumes a cursor written without a model', async t => {
  const home = await isolate(t);
  const earlier = claudePiece(1, undefined, 1000, undefined, 'other');
  const pending = claudePiece(2, undefined, 2, creation1h);
  const named = claudePiece(3, sonnet, 6);
  for (const incremental of [false, true]) {
    const { summary, events } = await streamClaude(home, [earlier, pending, named], incremental);
    assert.equal(summary.localMetrics?.requestCount, 2);
    assert.deepEqual(events.map(event => [event.model, event.tokens]), [[sonnet, 5106], ['unknown', 1100]]);
  }
  const namedFirst = claudePiece(2, sonnet, 2, creation1h);
  const continuation = claudePiece(3, undefined, 6);
  for (const lines of [[namedFirst, continuation], [pending, named]]) {
    const { summary, events } = await streamClaude(home, lines, true, true);
    assert.equal(summary.knownCostUsd, 0.03039);
    assert.equal(summary.localMetrics?.requestCount, 1);
    assert.deepEqual(events.map(event => [event.model, event.tokens]), [[sonnet, 5106]]);
  }
});

test('Claude late partial cache write evidence keeps the recorded duration and fee', async t => {
  const home = await isolate(t);
  const first = claudePiece(2, sonnet, 2, creation1h);
  const older = claudePiece(1, sonnet, 1, { ephemeral_5m_input_tokens: 0 });
  for (const incremental of [false, true]) {
    for (const lines of [[first, older], [older, first, older]]) {
      const { summary, events, rows } = await streamClaude(home, lines, incremental);
      assert.equal(summary.tokens, 5102);
      assert.equal(events[0]?.cacheWrite1hTokens, 5000);
      assert.equal(events[0]?.cacheWrite5mTokens, 0);
      assert.equal(events[0]?.parts.cache_creation_input_tokens, 5000);
      assert.equal(summary.knownCostUsd, 0.03033);
      assert.equal(rows[0]?.costUsd, summary.knownCostUsd);
    }
  }
});

test('Claude combines disjoint TTL evidence only within the known cache write total', async t => {
  const home = await isolate(t);
  const ttl = (second: number, counts: Record<string, number>) =>
    claudePiece(second, sonnet, 2, counts, 'm', { cache_creation_input_tokens: 5000 });
  const one = ttl(2, { ephemeral_1h_input_tokens: 4000 });
  const five = ttl(3, { ephemeral_5m_input_tokens: 1000 });
  const older = ttl(1, { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 5000 });
  for (const lines of [[one, five, older], [five, one, older]]) {
    for (const incremental of [false, true]) {
      const { summary, events, rows } = await streamClaude(home, lines, incremental);
      const event = events[0]!;
      assert.equal(event.cacheWrite1hTokens, 4000);
      assert.equal(event.cacheWrite5mTokens, 1000);
      assert.equal(event.parts.cache_creation_input_tokens, 5000);
      assert.equal(summary.tokens, 5102);
      assert.equal(summary.knownCostUsd, 0.02808);
      assert.equal(rows[0]?.costUsd, summary.knownCostUsd);
    }
  }
});

test('Claude upgrades consumed fragments without recharging unkeyed or offline records', async t => {
  const home = await isolate(t);
  const dir = join(home, 'history'), path = join(home, '.claude/projects/test/history.jsonl');
  const config = { dataDir: dir, hostname: 'fixture', deviceId: 'test', statsSince: '2026-12-01T00:00:00Z' };
  await mkdir(dir);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(join(dir, 'config.json'), JSON.stringify(config));
  const unkeyed = JSON.parse(claudePiece(1, sonnet, 10));
  delete unkeyed.message.id;
  unkeyed.timestamp = '2026-12-09T12:00:01Z';
  const ttl = [claudePiece(2, sonnet, 2, creation1h), claudePiece(1, sonnet, 1, { ephemeral_5m_input_tokens: 0 })];
  const model = [claudePiece(4, sonnet, 2, creation1h, 'model'), claudePiece(5, undefined, 6, undefined, 'model')]
    .map(line => line.replace('T10:', 'T11:'));
  await writeFile(path, [JSON.stringify(unkeyed) + '\n', ...ttl, ...model].join('').trimEnd());
  await syncClaude(dir, config);
  await syncSessionSource(dir, 'claude');
  // Reproduce the old persisted projections without touching the original lines.
  const queue = join(dir, 'queue/2026-12.jsonl');
  const rows = (await readFile(queue, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const times = (stamp: string) => new Date(stamp).getUTCHours();
  for (const row of rows) {
    if (times(row.hour_start) === 10) row.pricing_requests[0].cacheWrite1hTokens = 0;
    if (times(row.hour_start) === 11) row.model = 'unknown';
  }
  await writeFile(queue, rows.map(row => JSON.stringify(row) + '\n').join(''));
  const cursor = join(dir, 'cursors.json'), cursors = JSON.parse(await readFile(cursor, 'utf8'));
  delete cursors.claude.files[path].streamRevision;
  for (const key of Object.keys(cursors.claude.seenUsage)) {
    const previous = cursors.claude.seenUsage[key];
    delete previous.model;
    if (times(previous.pricing_requests[0].timestamp) === 10) previous.pricing_requests[0].cacheWrite1hTokens = 0;
  }
  await writeFile(cursor, JSON.stringify(cursors));
  const sessions = join(dir, 'sessions/claude.json'), stored = JSON.parse(await readFile(sessions, 'utf8'));
  stored.files[path].usageRevision = 1;
  for (const event of Object.values(stored.files[path].observations) as { timestamp: string; pricingFact: { cacheWrite1hTokens?: number } }[]) {
    if (times(event.timestamp) === 10) event.pricingFact.cacheWrite1hTokens = 0;
  }
  await writeFile(sessions, JSON.stringify(stored));
  const scan = async () => {
    resetCursorsCache(dir);
    const result = await syncClaude(dir, config);
    await syncSessionSource(dir, 'claude');
    return result;
  };
  const offline = join(home, 'offline.jsonl');
  await rename(path, offline);
  assert.equal((await scan()).bucketsWritten, 0);
  assert.equal(await readFile(queue, 'utf8'), rows.map(row => JSON.stringify(row) + '\n').join(''));
  await rename(offline, path);
  // The old cursor consumed a valid last record before its newline was appended.
  await appendFile(path, '\n' + claudePiece(6, sonnet, 3, undefined, 'new').replace('T10:', 'T13:'));
  await scan();
  assert.equal((await scan()).bucketsWritten, 0);
  const trace = await readUsageTrace(dir, { all: true }, { now: new Date('2026-12-12T00:00:00Z') });
  assert.deepEqual(trace.issues.examples, []);
  assert.equal(trace.summary.tokens, 5102 + 5106 + 110 + 103);
  const events = trace.records.flatMap(row => row.events).filter(row => row.tokens);
  assert.equal(events.length, 4);
  assert.ok(events.every(row => row.model === sonnet));
  assert.equal(events.find(row => row.tokens === 5102)?.cacheWrite1hTokens, 5000);
  const history = await readSessionHistory(dir, ['claude']);
  assert.equal(history.observations.find(row => row.tokens === 5102)?.pricingFact?.cacheWrite1hTokens, 5000);
});

test('Claude upgrade leaves buckets without matching request evidence intact', async t => {
  const home = await isolate(t);
  const dir = join(home, 'history'), path = join(home, '.claude/projects/test/history.jsonl');
  const config = { dataDir: dir, hostname: 'fixture', deviceId: 'test', statsSince: '2026-12-01T00:00:00Z' };
  await mkdir(dir);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(join(dir, 'config.json'), JSON.stringify(config));
  await writeFile(path, claudePiece(1, sonnet, 2, creation1h) + claudePiece(2, undefined, 6));
  await syncClaude(dir, config);
  const cursor = join(dir, 'cursors.json'), cursors = JSON.parse(await readFile(cursor, 'utf8'));
  delete cursors.claude.files[path].streamRevision;
  await writeFile(cursor, JSON.stringify(cursors));
  const queue = join(dir, 'queue/2026-12.jsonl');
  const bucket = JSON.parse(await readFile(queue, 'utf8'));
  delete bucket.pricing_requests;
  const before = ['unknown', 'claude-opus-4-5'].map(model => JSON.stringify({ ...bucket, model }) + '\n').join('');
  await writeFile(queue, before);
  resetCursorsCache(dir);
  assert.equal((await syncClaude(dir, config)).bucketsWritten, 0);
  assert.equal(await readFile(queue, 'utf8'), before);
});
