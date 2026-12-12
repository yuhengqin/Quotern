import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseClaudeIncremental } from '../src/parsers/claude.js';
import { loadBucketsForRange, resetCursorsCache } from '../src/queue/index.js';
import { readSessionHistory, syncSessionSource } from '../src/session-collector.js';
import { syncClaude } from '../src/sync/index.js';
import type { ClaudeFileCursor, QueueBucket, TokenTotals } from '../src/types.js';
import { readUsageTrace } from '../src/usage-history.js';
import { isolateAgentHome } from './platform-fixtures.js';

type Capture = { file: number; seen: Record<string, number>; rows: number[] };
type Sample = { scenario: string; version: string; batch: string; original: Capture; interim: Capture };
// Actual syncClaude output from bc9ebd6 and 24139f8, before and after a poll
// with 7b41e96. Only path/inode are machine-specific. Identical rows share indices.
const fixture: {
  inputs: Record<string, object[]>; files: Omit<ClaudeFileCursor, 'inode'>[];
  usage: TokenTotals[]; queue: QueueBucket[]; cases: Sample[];
} = JSON.parse(await readFile(new URL('../../test/fixtures/usage-replay/claude-release-upgrade.json', import.meta.url), 'utf8'));
const sonnet = 'claude-sonnet-4-5', opus = 'claude-opus-4-5';
const jsonl = (rows: object[]) => rows.map(row => JSON.stringify(row) + '\n').join('');

async function install(t: TestContext, sample: Sample, state: Capture) {
  const home = await mkdtemp(join(tmpdir(), 'quotern-claude-upgrade-'));
  const restore = isolateAgentHome(home);
  t.after(async () => { restore(); await rm(home, { recursive: true, force: true }); });
  const file = join(home, '.claude/projects/demo/session.jsonl'), dataDir = join(home, 'data');
  const config = { dataDir, hostname: 'fixture', deviceId: 'fixture', statsSince: '2026-01-01T00:00:00Z' };
  const queue = join(dataDir, 'queue/2026-12.jsonl'), cursor = join(dataDir, 'cursors.json');
  await mkdir(dirname(file), { recursive: true });
  await mkdir(dirname(queue), { recursive: true });
  await writeFile(join(dataDir, 'config.json'), JSON.stringify(config));
  await writeFile(file, jsonl(fixture.inputs[sample.scenario]!));
  const { ino, size } = await stat(file);
  assert.equal(size, fixture.files[state.file]!.offset);
  const seenUsage = Object.fromEntries(Object.entries(state.seen).map(([id, i]) => [id, fixture.usage[i]]));
  const files = { [file]: { inode: ino, ...fixture.files[state.file] } };
  await writeFile(cursor, JSON.stringify({ claude: { files, seenUsage, seenHashes: Object.keys(seenUsage) } }));
  await writeFile(queue, jsonl(state.rows.map(index => fixture.queue[index]!)));
  async function poll() {
    resetCursorsCache(dataDir);
    const result = await syncClaude(dataDir, config);
    assert.equal(result.error, undefined);
    await syncSessionSource(dataDir, 'claude');
    return result;
  }
  return { file, queue, cursor, poll, trace: () => readUsageTrace(dataDir, { all: true }, { now: new Date('2026-12-12T00:00:00Z') }),
    buckets: () => loadBucketsForRange(dataDir, config.statsSince), history: () => readSessionHistory(dataDir, ['claude']) };
}

for (const [label, duration] of [
  ['Claude upgrades restore mixed models from released whole and split request records', false],
  ['Claude upgrades restore mixed cache durations after an older migration', true],
] as const) {
  test(label, async t => {
    for (const sample of fixture.cases) {
      const { scenario, version, batch } = sample;
      const mix = scenario === 'mix', ttl = scenario === 'ttl', mixed = scenario === 'mixedModel';
      if ((mix || ttl) !== duration) continue;
      for (const stage of ['original', 'interim'] as const) {
        await t.test([scenario, version, batch, stage].join(' '), async t => {
          const saved = await install(t, sample, sample[stage]);
          await saved.poll();
          const trace = await saved.trace();
          assert.deepEqual(trace.issues.counts, {});
          assert.equal(trace.summary.tokens, mixed ? 12206 : duration ? 5102 : 5106);
          assert.equal(trace.summary.knownCostUsd, mixed ? 0.20589 : mix ? 0.02808 : ttl ? 0.03033 : 0.03039);
          assert.equal(trace.summary.localMetrics.requestCount, mixed ? 2 : 1);
          const rows = (await saved.buckets()).filter(row => row.total_tokens);
          assert.deepEqual(rows.map(row => [row.model, row.input_tokens, row.output_tokens, row.cache_creation_input_tokens,
            row.conversation_count, row.local_metrics?.requestCount]).sort(), [
            ...(mixed ? [[opus, 100, 7000, 0, 1, 1]] : []), [sonnet, 100, duration ? 2 : 6, 5000, 1, 1],
          ]);
          const events = trace.records.flatMap(row => row.events).filter(event => event.tokens);
          const observations = (await saved.history()).observations.filter(row => row.tokens);
          assert.equal(events.length, rows.length);
          assert.equal(observations.length, rows.length);
          for (const event of events) {
            const item = observations.find(row => row.pricingFact?.id === event.evidenceRef);
            assert.equal(item?.model, event.model);
            assert.equal(item?.tokens, event.tokens);
            assert.equal(item?.pricingFact?.cacheWrite1hTokens, event.cacheWrite1hTokens);
            assert.equal(item?.pricingFact?.cacheWrite5mTokens, event.cacheWrite5mTokens);
            if (event.model === sonnet) {
              assert.equal(event.cacheWrite1hTokens, mix ? 4000 : 5000);
              assert.equal(event.cacheWrite5mTokens ?? 0, mix ? 1000 : 0);
            }
          }
          assert.equal((await saved.poll()).bucketsWritten, 0);
        });
      }
    }
  });
}

test('Claude upgrades leave conflicting request evidence and unexplained balances intact', async t => {
  const sample = fixture.cases.find(row => row.version === '24139f8' && row.scenario === 'mixedModel' && row.batch === 'split')!;
  for (const conflict of ['session', 'time', 'balance', 'requests', 'prefix', 'duplicate']) {
    await t.test(conflict, async t => {
      const saved = await install(t, sample, sample.interim);
      const rows = structuredClone(sample.interim.rows.map(index => fixture.queue[index]!));
      const target = rows.find(row => row.model === opus && row.total_tokens === 7104)!;
      const fact = target.pricing_requests![1]!;
      if (conflict === 'session') fact.sessionRef = 'b'.repeat(64);
      if (conflict === 'time') fact.timestamp = '2026-12-09T10:29:05Z';
      if (conflict === 'balance') { target.input_tokens++; target.total_tokens++; }
      if (conflict === 'requests') target.local_metrics!.requestCount++;
      if (conflict === 'prefix') rows.find(row => row.model === sonnet)!.pricing_requests![0]!.output_tokens--;
      if (conflict === 'duplicate') target.pricing_requests!.push(fact);
      await writeFile(saved.queue, jsonl(rows));
      assert.equal((await saved.poll()).bucketsWritten, 0);
      assert.equal(await readFile(saved.queue, 'utf8'), jsonl(rows));
    });
  }
});

test('Claude upgrades a returning release file before charging its unread tail', async t => {
  const sample = fixture.cases.find(row => row.scenario === 'missing')!;
  const saved = await install(t, sample, sample.interim);
  await rename(saved.file, saved.file + '.offline');
  assert.equal((await saved.poll()).bucketsWritten, 0);
  assert.equal((await saved.trace()).summary.tokens, 106);
  await rename(saved.file + '.offline', saved.file);
  await appendFile(saved.file, jsonl([{ sessionId: 's', requestId: 'r', type: 'assistant', timestamp: '2026-12-09T10:31:00Z',
    message: { id: 'm', usage: { input_tokens: 100, output_tokens: 8 } } }]));
  await saved.poll();
  const trace = await saved.trace();
  assert.deepEqual(trace.issues.counts, {});
  assert.equal(trace.summary.tokens, 5108);
  assert.equal(trace.summary.localMetrics.requestCount, 1);
  assert.equal(trace.summary.knownCostUsd, 0.03042);
  assert.equal((await saved.poll()).bucketsWritten, 0);
});

test('A parser-only read cannot mark an unreconciled Claude cursor as upgraded', async t => {
  const sample = fixture.cases.find(row => row.scenario === 'missing')!;
  const saved = await install(t, sample, sample.interim);
  const { cursors } = await parseClaudeIncremental(JSON.parse(await readFile(saved.cursor, 'utf8')),
    '2026-01-01T00:00:00Z', [saved.file]);
  await writeFile(saved.cursor, JSON.stringify(cursors));
  await saved.poll();
  assert.equal((await saved.trace()).summary.tokens, 5106);
});

test('Claude release recovery requires consistent session evidence to restore missing amounts', async t => {
  const sample = fixture.cases.find(row => row.scenario === 'missing')!;
  for (const scenario of ['partial session', 'conflicting sessions', 'different last counters']) {
    await t.test(scenario, async t => {
      const saved = await install(t, sample, sample.interim);
      const original = await readFile(saved.file, 'utf8');
      const changed = scenario === 'partial session' ? original.replace('"sessionId"', '"ignoredId"')
        : scenario === 'conflicting sessions' ? original.replace('"sessionId":"s"', '"sessionId":"x"')
        : original.replace('"output_tokens":6', '"output_tokens":7');
      assert.notEqual(changed, original);
      assert.equal(Buffer.byteLength(changed), Buffer.byteLength(original));
      await writeFile(saved.file, changed);
      const queue = await readFile(saved.queue, 'utf8');
      const before = JSON.parse(await readFile(saved.cursor, 'utf8')).claude.seenUsage;
      assert.equal((await saved.poll()).bucketsWritten, 0);
      assert.equal(await readFile(saved.queue, 'utf8'), queue);
      assert.deepEqual(JSON.parse(await readFile(saved.cursor, 'utf8')).claude.seenUsage, before);
    });
  }
});
