import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { readUsageReport } from '../src/usage-report.js';
import { applyRemotePricingOverlay, getPricingFingerprint, getPricingStatus, resetPricingRuntime } from '../src/pricing/index.js';
import { encodeUsageBatch, NEXT_CURSORS, PENDING_BATCH } from '../src/queue/storage.js';
import { readUsageAudit, readUsageTrace, compareUsageHistory } from '../src/usage-history.js';
import type { QueueBucket } from '../src/types.js';

const now = new Date('2026-10-20T00:00:00Z');
const query = { fromDate: '2026-10-16', toDate: '2026-10-16' };
const hour = '2026-10-15T16:00:00.000Z';
const hash = (id: string) => createHash('sha256').update(id).digest('hex');
const parts = (n: number) => ({ input_tokens: n, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0 });
const row = (n: number, patch: Partial<QueueBucket> = {}): QueueBucket => ({
  hour_start: hour, source: 'codex', collector: 'codex-cli', project: 'fixture', model: 'test-unit',
  ...parts(n), total_tokens: n, conversation_count: 1, ...patch,
});
const fact = (id: string, n: number) => ({ ...parts(n), requestInputTokens: n, timestamp: hour, id: hash(id) });
const file = (dir: string) => join(dir, 'queue/2026-10.jsonl');
const encode = (rows: unknown[]) => rows.map(row => JSON.stringify(row) + '\n').join('');
const rate = (n: number) => JSON.stringify({ version: 1, models: { 'test-unit': { input: n } } });
async function fixture(t: TestContext, rows: QueueBucket[]) {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-usage-history-'));
  t.after(async () => { resetPricingRuntime(); await rm(dir, { recursive: true, force: true }); });
  await mkdir(join(dir, 'queue'));
  await writeFile(join(dir, 'config.json'), JSON.stringify({ statsSince: '2026-10-01T00:00:00Z', hostname: 'sensitive-host' }));
  await writeFile(join(dir, 'pricing-manual.json'), rate(1));
  await writeFile(file(dir), encode(rows));
  return dir;
}
async function state(dir: string) {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter(f => f.isFile()).map(f => join(f.parentPath, f.name)).sort();
  return Promise.all(files.map(async path => [path, hash(await readFile(path, 'utf8'))]));
}

test('trace retains physical revisions, applies pending absolute rows once, and matches normal usage selection', async t => {
  const request = { ...fact('request', 60), sessionRef: hash('session'), accountRef: hash('creator') };
  const dir = await fixture(t, [row(45), row(70), row(70), row(33, { project: 'elsewhere' }), row(500, { hour_start: '2026-10-15T15:30:00Z' })]);
  await writeFile(join(dir, NEXT_CURSORS), '{}');
  await writeFile(join(dir, PENDING_BATCH), encodeUsageBatch([row(100, { pricing_requests: [request] })], '{}'));
  const before = await state(dir);
  const filters = { ...query, project: 'fixture', sources: ['codex'] };
  const normal = await readUsageReport(dir, filters, { now });
  const trace = await readUsageTrace(dir, filters, { now });
  assert.deepEqual(trace.summary, normal.summary);
  assert.equal(trace.summary.tokens, 100);
  assert.equal(trace.summary.knownCostUsd, 0.0001);
  assert.equal(trace.storage.pending, true);
  assert.equal(trace.records.length, 1);
  assert.equal(trace.attribution.withSessionTokens, 60);
  assert.equal(trace.attribution.withAccountTokens, 60);
  assert.equal(trace.attribution.unknownAccountTokens, 40);
  assert.deepEqual(trace.records[0]!.revisions.map(r => [r.kind, r.line, r.tokens, r.deltaTokens]), [
    ['initial', 1, 45, 45], ['replacement', 2, 70, 25], ['repeated', 3, 70, 0], ['pending', 1, 100, 30],
  ]);
  assert.equal(trace.records[0]!.revisions[0]!.file, 'queue/2026-10.jsonl');
  assert.equal(trace.records[0]!.revisions.at(-1)!.file, PENDING_BATCH);
  assert.deepEqual(trace.records[0]!.events.map(e => e.tokens), [60, 40]);
  assert.doesNotMatch(JSON.stringify(trace), /sensitive-host|quotern-usage-history-/);
  assert.deepEqual(await state(dir), before);
});

test('audit reports malformed lines and duplicated evidence without exposing data or discarding later rows', async t => {
  const shared = fact('same', 50);
  const dir = await fixture(t, [row(50, { pricing_requests: [shared] })]);
  await appendFile(file(dir), '\n{"sensitive-prompt"\n{}\n' + encode([row(60, { project: 'other', total_tokens: 8, pricing_requests: [shared] })]));
  const before = await state(dir);
  const report = await readUsageAudit(dir, query, { now });
  assert.equal(report.summary.tokens, 110);
  assert.equal(report.complete, false);
  assert.equal(report.issues.counts.invalid_json, 1);
  assert.equal(report.issues.counts.invalid_bucket, 1);
  assert.equal(report.issues.counts.total_mismatch, 1);
  assert.equal(report.issues.counts.duplicate_across_buckets, 1);
  assert.equal(report.issues.examples.find(i => i.code === 'invalid_json')!.line, 3);
  assert.doesNotMatch(JSON.stringify(report), /sensitive-prompt|sensitive-host/);
  assert.deepEqual(await state(dir), before);
  const trace = await readUsageTrace(dir, query, { now, limit: 1, offset: 1 });
  assert.equal(trace.records.length, 1);
  assert.equal(trace.records[0]!.revisions[0]!.line, 5);
  assert.equal(trace.summary.tokens, 110);
  assert.equal(trace.pagination.total, 2);
  await assert.rejects(readUsageTrace(dir, query, { now, limit: 0 }), /LIMIT/);
});

test('invalid quality is diagnosed without coercion, loss of tokens or false revisions', async t => {
  const before = await fixture(t, [row(10, { token_quality: 'recorded' })]);
  for (const token_quality of [{ toString: 0 }, ['recorded'], '__proto__', null]) {
    const invalid = { ...row(10), token_quality };
    const dir = await fixture(t, []);
    await writeFile(file(dir), encode([invalid, invalid]));
    const saved = await state(dir);
    const audit = await readUsageAudit(dir, { all: true }, { now });
    const trace = await readUsageTrace(dir, query, { now });
    const diff = await compareUsageHistory(before, dir, query, { now });
    for (const report of [audit, trace, diff.after]) {
      assert.equal(report.summary.tokens, 10);
      assert.equal(report.summary.knownCostUsd, 0.00001);
      assert.equal(report.issues.counts.invalid_quality, 1);
      assert.deepEqual(report.summary.costExplanation.tokenQualityTokens,
        { recorded: 0, estimated: 0, ledger: 0, mixed: 0, unknown: 10 });
    }
    assert.deepEqual((await readUsageReport(dir, query, { now })).summary, audit.summary);
    assert.equal(trace.records[0]!.events[0]!.quality, null);
    assert.equal(trace.records[0]!.revisions[1]!.kind, 'repeated');
    assert.deepEqual(diff.changes.map(change => change.reasons), [['quality']]);
    assert.equal(diff.delta.tokens, 0);
    assert.equal(diff.delta.knownCostUsd, 0);
    assert.equal((await compareUsageHistory(dir, dir, query, { now })).pagination.total, 0);
    assert.deepEqual(await state(dir), saved);
  }
});

test('legacy ledger provenance survives absent quality but does not override malformed quality', async t => {
  const base = row(10, { collector: 'codex-ledger' });
  const dir = await fixture(t, [base]);
  const damaged = { ...base, project: 'damaged', token_quality: ['ledger'] };
  await appendFile(file(dir), encode([damaged]));
  const audit = await readUsageAudit(dir, query, { now });
  assert.equal(audit.issues.counts.invalid_quality, 1);
  assert.deepEqual(audit.summary.costExplanation.tokenQualityTokens,
    { recorded: 0, estimated: 0, ledger: 10, mixed: 0, unknown: 10 });
});

test('null pricing evidence is a revision in both directions, distinct from absent or empty evidence', async t => {
  const initial = row(10), empty = row(10, { pricing_requests: [] });
  const damaged = { ...initial, pricing_requests: null };
  const before = await fixture(t, [initial]);
  const after = await fixture(t, [initial]);
  await appendFile(file(after), encode([damaged, damaged]));
  const trace = await readUsageTrace(after, query, { now });
  assert.equal(trace.summary.tokens, 10);
  assert.equal(trace.issues.counts.invalid_fact, 1);
  assert.deepEqual(trace.records[0]!.revisions.map(r => [r.kind, r.deltaTokens, r.changes]), [
    ['initial', 10, ['added']], ['replacement', 0, ['evidence']], ['repeated', 0, []],
  ]);
  for (const [a, b] of [[before, after], [after, before]] as const) {
    const diff = await compareUsageHistory(a, b, query, { now });
    assert.equal(diff.pagination.total, 1);
    assert.deepEqual(diff.changes.map(item => item.reasons), [['evidence']]);
    assert.equal(diff.changes[0]!.deltaTokens, 0);
    assert.equal(diff.changes[0]!.deltaKnownCostUsd, 0);
    assert.equal((a === after ? diff.before : diff.after).issues.counts.invalid_fact, 1);
  }
  await appendFile(file(after), encode([empty]));
  assert.equal((await compareUsageHistory(before, after, query, { now })).pagination.total, 0);
  await appendFile(file(after), encode([initial]));
  const fixed = await readUsageTrace(after, query, { now });
  assert.equal(fixed.issues.count, 0);
  assert.deepEqual(fixed.records[0]!.revisions.slice(-2).map(r => [r.kind, r.changes]), [
    ['replacement', ['evidence']], ['repeated', []],
  ]);
  assert.equal((await compareUsageHistory(before, after, query, { now })).pagination.total, 0);
});

test('manual recovery contributes only when no equivalent base request exists, including outside the filter', async t => {
  const imported = (id: string) => row(15, { source: 'claude', collector: 'claude-code-cli', pricing_requests: [fact(id, 15)], token_quality: 'recorded' });
  const dir = await fixture(t, [{ ...imported('duplicate'), project: 'other' }]);
  await writeFile(join(dir, 'usage-recovery.json'), JSON.stringify({ version: 1, rows: [imported('duplicate'), imported('new')] }));
  const trace = await readUsageTrace(dir, { ...query, project: 'fixture' }, { now });
  assert.equal(trace.summary.tokens, 15);
  assert.equal(trace.records[0]!.revisions[0]!.kind, 'recovery');
  assert.equal(trace.records[0]!.revisions[0]!.line, 2);
  assert.equal(trace.records[0]!.events[0]!.requestRef, hash('new'));
});

test('diff distinguishes quantity, price-only, identity-only, added and removed rows and restores process pricing', async t => {
  const a = row(100, { pricing_requests: [fact('a', 100)] });
  const b = row(100, { project: 'changed' });
  const c = row(100, { project: 'identity', model: 'unpriced-history-model', pricing_requests: [fact('c', 100)] });
  const before = await fixture(t, [a, b, c, row(20, { project: 'old' })]);
  const after = await fixture(t, [a, row(150, { project: 'changed' }),
    { ...c, pricing_requests: [{ ...fact('c', 100), accountRef: hash('account') }] }, row(30, { project: 'new' })]);
  await writeFile(join(after, 'pricing-manual.json'), rate(2));
  applyRemotePricingOverlay({ exact: { 'test-unit': { input: 99 } } });
  const fingerprint = getPricingFingerprint(), status = getPricingStatus();
  const diff = await compareUsageHistory(before, after, query, { now });
  assert.equal(diff.delta.tokens, 60);
  assert.equal(diff.delta.knownCostUsd, 0.00034);
  const reasons = (project: string) => diff.changes.find(row => row.project === project)!.reasons;
  assert.deepEqual(reasons('fixture'), ['pricing']);
  assert.ok(reasons('changed').includes('tokens'));
  assert.deepEqual(reasons('identity'), ['evidence']);
  assert.deepEqual(reasons('new'), ['added']);
  assert.deepEqual(reasons('old'), ['removed']);
  assert.equal(diff.pagination.total, 5);
  assert.equal(getPricingFingerprint(), fingerprint);
  assert.deepEqual(getPricingStatus(), status);
  assert.equal((await compareUsageHistory(after, after, query, { now })).changes.length, 0);
});

test('a corrupt pending cursor is diagnosed read-only and never installed by audit', async t => {
  const dir = await fixture(t, [row(50)]);
  await writeFile(join(dir, NEXT_CURSORS), '{"other":{}}');
  await writeFile(join(dir, PENDING_BATCH), encodeUsageBatch([row(100)], '{}'));
  const before = await state(dir);
  const audit = await readUsageAudit(dir, query, { now });
  assert.equal(audit.issues.counts.invalid_pending_cursors, 1);
  assert.equal(audit.complete, false);
  assert.deepEqual(await state(dir), before);
});

test('unusable pricing and malformed annotations cannot erase usage or reuse another directory’s prices', async t => {
  const dir = await fixture(t, [row(30), row(50, { pricing_requests: [{ ...fact('bad', 50), accountRef: 'sensitive-account' }] })]);
  await writeFile(join(dir, 'pricing-manual.json'), '{');
  await writeFile(join(dir, 'pricing-overlay.json'), '{"exact":false}');
  applyRemotePricingOverlay({ exact: { 'test-unit': { input: 999 } } });
  const fingerprint = getPricingFingerprint();
  const audit = await readUsageAudit(dir, query, { now });
  assert.equal(audit.summary.tokens, 50);
  assert.deepEqual(audit.summary, (await readUsageReport(dir, query, { now })).summary);
  assert.equal(audit.attribution.unknownAccountTokens, 50);
  assert.equal(audit.issues.counts.invalid_fact, 1);
  assert.equal(audit.issues.counts.invalid_manual_pricing, 1);
  assert.equal(audit.issues.counts.invalid_overlay, 1);
  assert.equal(audit.complete, false);
  assert.doesNotMatch(JSON.stringify(audit), /sensitive-account/);
  assert.equal(getPricingFingerprint(), fingerprint);
});

test('mismatched request dates and same-total replacement produce explicit trace warnings and field changes', async t => {
  const dir = await fixture(t, [row(20), row(15, { total_tokens: 20, output_tokens: 5, pricing_requests: [
    { ...fact('bad-time', 15), timestamp: '2026-10-15T17:00:00Z' },
  ] })]);
  const trace = await readUsageTrace(dir, query, { now });
  assert.equal(trace.issues.counts.timestamp_mismatch, 1);
  assert.equal(trace.records[0]!.revisions[1]!.deltaTokens, 0);
  assert.deepEqual(trace.records[0]!.revisions[1]!.changes, ['tokens', 'evidence']);
});

test('reverse diff preserves negative signed changes and page totals', async t => {
  const left = await fixture(t, [row(500), row(20, { project: 'old' })]);
  const right = await fixture(t, [row(250)]);
  const diff = await compareUsageHistory(left, right, query, { now, limit: 1 });
  assert.equal(diff.delta.tokens, -270);
  assert.equal(diff.delta.knownCostUsd, -0.00027);
  assert.equal(diff.pagination.total, 2);
  assert.equal(diff.changes.length, 1);
  assert.equal(diff.changes[0]!.deltaTokens, -250);
});

test('invalid UTF-8 is reported at the original line and cannot create a replacement project', async t => {
  const dir = await fixture(t, [row(10, { project: '项目�' })]);
  const corrupted = Buffer.from(encode([row(100, { project: 'corrupt-byte' })]));
  corrupted[corrupted.indexOf('corrupt-byte')] = 0xff;
  await appendFile(file(dir), corrupted);
  await appendFile(file(dir), encode([row(20, { project: '项目乙' })]));
  const trace = await readUsageTrace(dir, query, { now });
  assert.equal(trace.complete, false);
  assert.equal(trace.issues.examples[0]?.code, 'invalid_encoding');
  assert.equal(trace.issues.examples[0]?.line, 2);
  assert.equal(trace.summary.tokens, 30);
  assert.deepEqual(trace.records.map(record => record.revisions[0]!.line), [1, 3]);
  assert.deepEqual((await readUsageReport(dir, query, { now })).summary, trace.summary);
});

test('a broken pending journal is reported without trusting its rows or changing the source', async t => {
  const dir = await fixture(t, [row(50)]);
  for (const bad of ['{"rows":[', encodeUsageBatch([row(100)], '{}').replace('"input_tokens":100', '"input_tokens":700')]) {
    await writeFile(join(dir, PENDING_BATCH), bad);
    const before = await state(dir);
    const trace = await readUsageTrace(dir, query, { now });
    assert.equal(trace.complete, false);
    assert.equal(trace.issues.examples[0]?.code, 'invalid_pending_batch');
    assert.equal(trace.summary.tokens, 50);
    assert.equal(trace.records[0]?.revisions.length, 1);
    assert.deepEqual(await state(dir), before);
  }
});

test('manual recovery and damaged base evidence remain auditable without inventing full request counts', async t => {
  const { selectRecoveryRows } = await import('../src/usage-recovery.js');
  const imported = row(15, { source: 'claude', collector: 'claude-code-cli', pricing_requests: [fact('manual', 15)], token_quality: 'recorded' });
  const dir = await fixture(t, []);
  await writeFile(join(dir, 'usage-recovery.json'), JSON.stringify({ version: 1, rows: [imported] }));
  for (const damaged of [{ unexpected: 'private-text' }, [null], [{ id: hash('manual'), input_tokens: -1 }]]) {
    const older = { ...imported, input_tokens: 20, pricing_requests: damaged, total_tokens: undefined, conversation_count: undefined, reasoning_output_tokens: undefined } as unknown as QueueBucket;
    await writeFile(file(dir), encode([older]));
    const trace = await readUsageTrace(dir, query, { now });
    assert.equal(trace.summary.tokens, 35);
    assert.equal(trace.issues.counts.invalid_fact, 1);
    assert.equal(trace.issues.counts.total_mismatch, undefined);
    assert.equal(trace.summary.localMetrics.requestCount, null);
    assert.equal(trace.summary.localMetrics.knownRequestCount, 1);
    assert.equal(trace.records[0]?.revisions.at(-1)?.deltaTokens, 15);
    assert.doesNotMatch(JSON.stringify(trace), /private-text/);
    assert.deepEqual(trace.summary, (await readUsageReport(dir, query, { now })).summary);
    assert.deepEqual(selectRecoveryRows([older], [imported]), { rows: [], duplicate: 0, uncertain: 1 });
  }
});

test('many recovery requests in one bucket preserve every input and scan prior facts only once', async t => {
  const { mergeRecoveryRows } = await import('../src/usage-recovery.js');
  const item = (i: number) => row(1, { source: 'claude', collector: 'claude-code-cli', pricing_requests: [fact('entry-' + i, 1)], token_quality: 'recorded' });
  const original = { ...item(0), token_quality: 'estimated' as const };
  const entries = Array.from({ length: 300 }, (_, i) => item(i + 1));
  const dir = await fixture(t, [original]);
  await writeFile(join(dir, 'usage-recovery.json'), JSON.stringify({ version: 1, rows: entries }));
  const saved = JSON.stringify([original, entries]);
  let reads = 0;
  const first = original.pricing_requests![0]!, id = first.id;
  Object.defineProperty(first, 'id', { enumerable: true, get() { reads++; return id; } });
  const [merged] = mergeRecoveryRows([original], entries);
  assert.ok(reads < 10, 'base evidence was re-read ' + reads + ' times');
  assert.equal(merged!.token_quality, 'mixed');
  assert.equal(merged!.total_tokens, 301);
  assert.equal(merged!.pricing_requests?.length, 301);
  assert.equal(JSON.stringify([original, entries]), saved);
  const trace = await readUsageTrace(dir, query, { now });
  assert.equal(trace.summary.tokens, 301);
  assert.equal(trace.records[0]?.events.length, 301);
  assert.equal(trace.records[0]?.revisions.length, 301);
  assert.deepEqual(trace.records[0]?.revisions[1]?.changes, ['tokens', 'quality', 'metrics', 'evidence']);
  assert.deepEqual(trace.records[0]?.revisions.at(-1)?.changes, ['tokens', 'metrics', 'evidence']);
  assert.equal(trace.records[0]?.revisions.at(-1)?.tokens, 301);
});

test('untrusted metric labels and malformed optional evidence cannot leak into trace or suppress the quantities', async t => {
  const { validStoredBucket } = await import('../src/queue/validation.js');
  for (const missingReasons of [123, ['private-reason']]) {
    const broken = row(20, { token_quality: 'private-quality', local_metrics: {
      version: 1, requestCount: 10, requestCountComplete: true, cacheReadComplete: true, cacheWriteComplete: true, missingReasons,
    } } as unknown as QueueBucket);
    const dir = await fixture(t, [broken]);
    const trace = await readUsageTrace(dir, query, { now });
    assert.equal(trace.summary.tokens, 20);
    assert.equal(trace.issues.examples.some(issue => issue.code === 'invalid_metrics'), true);
    assert.equal(trace.issues.examples.some(issue => issue.code === 'invalid_quality'), true);
    assert.equal(trace.records[0]!.events[0]!.quality, null);
    assert.equal(trace.summary.localMetrics.requestCount, null);
    assert.doesNotMatch(JSON.stringify(trace), /private-reason|private-quality/);
    assert.deepEqual(trace.summary, (await readUsageReport(dir, query, { now })).summary);
    assert.equal(validStoredBucket(broken), false);
  }
});
