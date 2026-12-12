import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseClaudeIncremental } from '../src/parsers/claude.js';
import { validStoredBucket } from '../src/queue/validation.js';
import { createHash } from 'node:crypto';
import type { QueueBucket } from '../src/types.js';
import { explainRowCost } from '../src/pricing/index.js';
import { usageEventsForBucket, usageSessionReference } from '../src/usage-event.js';

const since = '2026-01-01T00:00:00.000Z';
const claude = (sessionId: string | undefined, output_tokens: number) => JSON.stringify({ sessionId, type: 'assistant',
  timestamp: '2026-10-01T03:07:00Z', requestId: 'private-request', message: { id: 'private-message', model: 'model-a',
    content: 'private-content', usage: { input_tokens: 10, output_tokens } } }) + '\n';

test('Claude streaming updates keep the verified session without leaking identifiers', async t => {
  const root = await mkdtemp(join(tmpdir(), 'quotern-usage-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'fixture.jsonl');
  await writeFile(path, claude('private-session', 1) + claude(undefined, 2));
  const first = await parseClaudeIncremental({}, since, [path]);
  const ref = createHash('sha256').update(JSON.stringify(['claude', 'private-session'])).digest('hex');
  assert.equal(first.result.buckets[0]!.pricing_requests![0]!.sessionRef, ref);
  assert.doesNotMatch(JSON.stringify(first.result.buckets), /private-/);
  await appendFile(path, claude(undefined, 3));
  const second = await parseClaudeIncremental(first.cursors, since, [path]);
  assert.equal(second.result.buckets[0]!.pricing_requests![0]!.sessionRef, ref);
  await appendFile(path, claude('private-other', 4));
  const conflict = await parseClaudeIncremental(second.cursors, since, [path]);
  assert.equal(conflict.result.buckets[0]!.pricing_requests![0]!.sessionRef, null);
  await appendFile(path, claude('private-session', 5));
  const again = await parseClaudeIncremental(conflict.cursors, since, [path]);
  assert.equal(again.result.buckets[0]!.pricing_requests![0]!.sessionRef, null);
});

test('storage rejects cleartext references and unknown metering evidence before publication', () => {
  const parts = { input_tokens: 1, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0 };
  const bucket = { ...parts, source: 'claude', model: 'model-a', project: 'fixture', hour_start: since };
  const fact = { ...parts, id: 'legacy', timestamp: since };
  assert.equal(validStoredBucket({ ...bucket, pricing_requests: [fact] }), true);
  for (const patch of [{ sessionRef: 'private-session' }, { accountRef: 'private-account' }, { meterKind: 'guess' }, { requestInputTokens: -1 }]) {
    assert.equal(validStoredBucket({ ...bucket, pricing_requests: [{ ...fact, ...patch }] }), false);
  }
});


const parts = { input_tokens: 20, output_tokens: 4, cached_input_tokens: 2, cache_creation_input_tokens: 3, reasoning_output_tokens: 1 };
const base: QueueBucket = { ...parts, source: 'codex', model: 'gpt-5', project: 'a|b', hour_start: since, total_tokens: 1234, conversation_count: 1 };
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
test('partial historical evidence and excess annotations conserve the actual five-field total', () => {
  const request = { ...parts, input_tokens: 5, id: hash('request'), timestamp: since, requestInputTokens: 10,
    sessionRef: usageSessionReference('codex', 's'), accountRef: hash('account') };
  const row = { ...base, pricing_requests: [request, { ...request, id: hash('overflow') }] };
  const snapshot = structuredClone(row);
  const { events, issues } = usageEventsForBucket(row);
  assert.deepEqual(events.map(e => [e.kind, e.tokens]), [['request', 15], ['aggregate', 15]]);
  assert.equal(events[0]!.sessionRef, request.sessionRef);
  assert.equal(events[0]!.accountRef, request.accountRef);
  assert.equal(events[1]!.accountRef, null);
  assert.equal(events[1]!.sessionRef, null);
  assert.equal(events[1]!.timestamp, null);
  assert.equal(events[0]!.project, 'a|b');
  assert.equal(events[0]!.requestRef, request.id);
  assert.deepEqual(issues.map(i => i.code), ['total_mismatch', 'fact_exceeds_bucket']);
  assert.equal(explainRowCost(row).requestPricing!.legacyTokens, events[1]!.tokens);
  assert.deepEqual(row, snapshot);
});

test('duplicate identity, legacy quantities, cumulative deltas and ledger entries cannot invent requests', () => {
  const fact = { ...parts, id: 'raw-legacy-id', timestamp: since };
  const row = { ...base, total_tokens: 30, pricing_requests: [fact, fact] };
  const { events, issues } = usageEventsForBucket(row);
  assert.deepEqual(issues.map(i => i.code), ['duplicate_fact']);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.kind, 'delta');
  assert.equal(events[0]!.requestRef, null);
  assert.doesNotMatch(JSON.stringify({ events, issues }), /raw-legacy-id/);
  const ledger = usageEventsForBucket({ ...base, collector: 'codex-ledger' }).events[0]!;
  assert.equal(ledger.kind, 'ledger');
  assert.equal(ledger.tokens, 30);
  const aggregate = usageEventsForBucket({ ...base, source: 'historical', total_tokens: 30 }).events[0]!;
  assert.equal(aggregate.kind, 'aggregate');
  assert.equal(aggregate.sessionRef, null);
  assert.equal(aggregate.quality, null);
  assert.notEqual(usageSessionReference('codex', 's'), usageSessionReference('claude', 's'));
});

test('account references stay local, and older recovery documents still deduplicate against annotated requests', async () => {
  const { aggregateForIngest } = await import('../src/aggregate.js');
  const { selectRecoveryRows, validateRecoveryDocument } = await import('../src/usage-recovery.js');
  const fact = { ...parts, id: hash('claude-request'), timestamp: since, requestInputTokens: 25 };
  const recovered: QueueBucket = { ...base, source: 'claude', project: 'fixture', total_tokens: 30, token_quality: 'recorded', pricing_requests: [fact] };
  const candidate = validateRecoveryDocument({ version: 1, rows: [recovered] });
  const local = { ...recovered, pricing_requests: [{ ...fact, sessionRef: hash('s') }] };
  assert.deepEqual(selectRecoveryRows([local], candidate), { rows: [], duplicate: 1, uncertain: 0 });
  const remote = aggregateForIngest([{ ...local, pricing_requests: [{ ...fact, sessionRef: hash('s'), accountRef: hash('acct') }] }]);
  assert.doesNotMatch(JSON.stringify(remote), /pricing_requests|accountRef|sessionRef|[a-f0-9]{64}/);
});

test('duplicate request facts cannot reapply an independently priced request to unannotated quantities', () => {
  const fact = { ...parts, id: hash('request'), timestamp: since, requestInputTokens: 25 };
  const row = { ...base, input_tokens: 40, output_tokens: 8, cached_input_tokens: 4, cache_creation_input_tokens: 6, reasoning_output_tokens: 2,
    total_tokens: 60, pricing_requests: [fact, fact] };
  assert.equal(explainRowCost(row).requestPricing!.requests, 1);
  assert.deepEqual(usageEventsForBucket(row).events.map(e => [e.kind, e.tokens]), [['request', 30], ['aggregate', 30]]);
});
