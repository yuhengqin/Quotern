import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { parseClaudeIncremental } from '../src/parsers/claude.js';
import { parseCodexIncremental } from '../src/parsers/codex.js';
import { parseCursorCsv, recordsToBuckets } from '../src/parsers/cursor.js';
import { parseGeminiIncremental } from '../src/parsers/gemini.js';
import { traeUsageBuckets } from '../src/parsers/trae-usage.js';
import { parseZcodeIncremental } from '../src/parsers/zcode.js';
import type { QueueBucket } from '../src/types.js';
import { isolateAgentHome } from './platform-fixtures.js';

// Synthetic numeric projections. See docs/development-notes.md for the pinned
// definitions and the independently executed quotern-core 0.2.2 baseline.
const timestamp = '2026-06-09T10:29:58.000Z';
const since = '2026-06-01T00:00:00.000Z';
const model = 'fixture-model';
const tokenUsage = { input_tokens: 13, cached_input_tokens: 3, output_tokens: 7, reasoning_output_tokens: 2, total_tokens: 20 };
const logs = {
  codex: { file: '.codex/sessions/rollout-fixture.jsonl', parse: parseCodexIncremental,
    // openai/codex rust-v0.50.0, TokenCountEvent in a flattened RolloutLine.
    rows: [{ type: 'turn_context', timestamp, payload: { model } },
      { type: 'event_msg', timestamp, payload: { type: 'token_count', info: {
        total_token_usage: tokenUsage, last_token_usage: tokenUsage, model_context_window: null }, rate_limits: null } }],
    expected: [10, 3, 0, 5, 2] },
  claude: { file: '.claude/projects/fixture/s.jsonl', parse: parseClaudeIncremental,
    // @anthropic-ai/sdk 0.54.0 Usage fields only. Claude Code wrapper version unknown.
    rows: [{ type: 'assistant', timestamp, sessionId: 's', requestId: 'r', message: { id: 'm', model, usage: {
      input_tokens: 10, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: 5 } } }],
    expected: [10, 3, 2, 5, 0] },
  gemini: { file: '.gemini/tmp/fixture/chats/session-fixture.json', parse: parseGeminiIncremental,
    // google-gemini/gemini-cli v0.15.0, ConversationRecord JSON (not JSONL).
    rows: [{ sessionId: 's', projectHash: 'fixture', startTime: timestamp, lastUpdated: timestamp, messages: [
      { type: 'gemini', model, id: 'm', content: [], timestamp, tokens: { input: 12, output: 5, cached: 0, thoughts: 2, tool: 1, total: 20 } },
    ] }], expected: [12, 0, 0, 6, 2] },
} as const;

function verify(rows: QueueBucket[], expected: readonly number[], cost?: number) {
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(row.hour_start, '2026-06-09T10:00:00.000Z');
  assert.equal(row.model, model);
  assert.deepEqual([row.input_tokens, row.cached_input_tokens, row.cache_creation_input_tokens,
    row.output_tokens, row.reasoning_output_tokens], expected);
  assert.equal(row.total_tokens, 20);
  assert.equal(row.reported_cost_usd, cost);
  assert.equal(row.snapshot?.accountRef, undefined);
  assert.ok(row.pricing_requests?.every(fact => !fact.accountRef) ?? true);
}

for (const [source, sample] of Object.entries(logs)) {
  test('historical numerical replay for ' + source, async t => {
    const home = await mkdtemp(join(tmpdir(), 'quotern-historical-'));
    const restore = isolateAgentHome(home);
    t.after(async () => { restore(); await rm(home, { recursive: true, force: true }); });
    const path = join(home, sample.file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, sample.rows.map(row => JSON.stringify(row) + '\n').join(''));
    const parsed = await sample.parse({}, since);
    verify(parsed.result.buckets, sample.expected);
    const next = await sample.parse(JSON.parse(JSON.stringify(parsed.cursors)), since);
    assert.deepEqual(next.result.buckets, []);
  });
}

// These are historical collector contracts, not identified vendor builds.
test('historical numerical replay for cursor', () => {
  const input = 'Date,Kind,Model,Max Mode,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output Tokens,Total Tokens,Cost\n'
    + [timestamp, 'Usage-based', model, 'No', 12, 10, 3, 5, 20, 0.05].join(',') + '\n';
  verify(recordsToBuckets(parseCursorCsv(input), since), [10, 3, 2, 5, 0], 0.05);
});

test('historical numerical replay for trae', () => {
  const row = { session_id: 's', model_name: model, usage_time: Date.parse(timestamp) / 1000, dollar_float: 0.12,
    extra_info: { input_token: 15, output_token: 5, cache_read_token: 3, cache_write_token: 0 } };
  verify(traeUsageBuckets([row, row], Date.parse(since) / 1000, row.usage_time), [12, 3, 0, 5, 0], 0.12);
});

test('historical numerical replay for zcode', async t => {
  const home = await mkdtemp(join(tmpdir(), 'quotern-zcode-history-'));
  const restore = isolateAgentHome(home);
  t.after(async () => { restore(); await rm(home, { recursive: true, force: true }); });
  const dir = join(home, '.zcode/cli/db');
  await mkdir(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'db.sqlite'));
  try {
    db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)');
    db.prepare('INSERT INTO message VALUES (?, ?, ?)').run('m', 's', JSON.stringify({
      role: 'assistant', providerID: 'zhipu', modelID: model, time: { created: Date.parse(timestamp) },
      tokens: { input: 10, output: 4, reasoning: 1, cache: { read: 3, write: 2 }, total: 20 },
    }));
  } finally { db.close(); }
  const parsed = await parseZcodeIncremental({}, since);
  verify(parsed.result.buckets, [10, 3, 2, 4, 1]);
  assert.deepEqual((await parseZcodeIncremental(JSON.parse(JSON.stringify(parsed.cursors)), since)).result.buckets, []);
});
