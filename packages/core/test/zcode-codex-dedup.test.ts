import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { parseCodexIncremental } from '../src/parsers/codex.js';
import { parseZcodeIncremental } from '../src/parsers/zcode.js';

function zstdFrame(text: string): Buffer {
  const bytes = Buffer.from(text);
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  const fcs = Buffer.alloc(4);
  fcs.writeUInt32LE(bytes.length, 0);
  const maxBlock = 128 * 1024;
  // Frame_Header_Descriptor=0x20 (Single_Segment_Flag=1) would select 1-byte FCS;
  // 0xa0 (FCS_Field_Size=2 => 4 bytes, Single_Segment_Flag=1) omits Window_Descriptor and declares exact 4-byte length.
  const out: Buffer[] = [magic, Buffer.from([0xa0]), fcs];
  if (bytes.length === 0) {
    const empty = Buffer.alloc(3);
    empty.writeUIntLE(1, 0, 3);
    out.push(empty);
    return Buffer.concat(out);
  }
  for (let offset = 0; offset < bytes.length; offset += maxBlock) {
    const slice = bytes.subarray(offset, Math.min(bytes.length, offset + maxBlock));
    const isLast = offset + maxBlock >= bytes.length ? 1 : 0;
    const blockHeader = Buffer.alloc(3);
    blockHeader.writeUIntLE((slice.length << 3) | isLast, 0, 3);
    out.push(blockHeader, slice);
  }
  return Buffer.concat(out);
}

test('ZCode with 50,001 static records does not re-emit evicted records across rounds', async () => {
  const root = await mkdtemp(join(tmpdir(), 'quotern-zcode-50k-'));
  const previousZcodeHome = process.env.ZCODE_HOME;
  try {
    const dbDir = join(root, 'cli', 'db');
    await mkdir(dbDir, { recursive: true });
    const db = new DatabaseSync(join(dbDir, 'db.sqlite'));
    db.exec(`
      CREATE TABLE message (id TEXT PRIMARY KEY, data TEXT);
      CREATE TABLE model_usage (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        assistant_message_id TEXT,
        model_id TEXT,
        started_at INTEGER,
        completed_at INTEGER,
        input_tokens INTEGER,
        output_tokens INTEGER,
        reasoning_tokens INTEGER,
        cache_creation_input_tokens INTEGER,
        cache_read_input_tokens INTEGER,
        computed_total_tokens INTEGER
      );
    `);
    const ts = Date.parse('2026-10-01T10:00:00Z');
    db.exec('BEGIN');
    const insert = db.prepare(
      'INSERT INTO model_usage VALUES (?, ?, NULL, ?, ?, ?, 6, 4, 0, 0, 0, 10)',
    );
    for (let i = 0; i < 50_001; i++) {
      insert.run(`u-${i}`, `s-${i}`, 'glm-4.7', ts, ts);
    }
    db.exec('COMMIT');
    db.close();

    process.env.ZCODE_HOME = root;
    const sumTokens = (buckets: Array<{ total_tokens: number }>) =>
      buckets.reduce((sum, bucket) => sum + bucket.total_tokens, 0);

    const round1 = await parseZcodeIncremental({}, '2026-01-01T00:00:00Z');
    assert.equal(sumTokens(round1.result.buckets), 500_010);

    const round2 = await parseZcodeIncremental(round1.cursors, '2026-01-01T00:00:00Z');
    assert.equal(sumTokens(round2.result.buckets), 0);

    const round3 = await parseZcodeIncremental(round2.cursors, '2026-01-01T00:00:00Z');
    assert.equal(sumTokens(round3.result.buckets), 0);
  } finally {
    if (previousZcodeHome === undefined) delete process.env.ZCODE_HOME;
    else process.env.ZCODE_HOME = previousZcodeHome;
    await rm(root, { recursive: true, force: true });
  }
});

test('Codex with >50,000 events avoids duplicate counting on .jsonl -> .zst conversion and archive moves', async () => {
  const root = await mkdtemp(join(tmpdir(), 'quotern-codex-50k-zst-'));
  const keys = ['HOME', 'USERPROFILE', 'CODEX_HOME', 'AI_USAGE_CODEX_HOME'] as const;
  const savedEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.CODEX_HOME = join(root, '.codex');
  delete process.env.AI_USAGE_CODEX_HOME;

  const sumTokens = (buckets: Array<{ total_tokens: number }>) =>
    buckets.reduce((sum, bucket) => sum + bucket.total_tokens, 0);

  try {
    const sessionsDir = join(root, '.codex', 'sessions');
    await mkdir(sessionsDir, { recursive: true });
    const plain = join(sessionsDir, 'rollout-large.jsonl');
    const lines: string[] = [
      JSON.stringify({ type: 'session_meta', payload: { id: 'large-codex-session', cwd: '/work/app' } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4' } }),
    ];
    const baseMs = Date.parse('2026-08-01T00:00:00Z');
    for (let i = 0; i < 50_005; i++) {
      // Spread events across hourly buckets so bucket merge stays linear, while
      // seenHashes still exceeds the old 50,000 cap inside one cursor state.
      const ts = new Date(baseMs + (i % 1000) * 1_800_000 + Math.floor(i / 1000) * 100).toISOString();
      lines.push(JSON.stringify({
        type: 'event_msg',
        timestamp: ts,
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 7, output_tokens: 3 } } },
      }));
    }
    const content = lines.join('\n') + '\n';
    await writeFile(plain, content, 'utf8');

    const round1 = await parseCodexIncremental({}, '2026-01-01T00:00:00Z');
    assert.equal(sumTokens(round1.result.buckets), 500_050);

    // Replace .jsonl with .jsonl.zst (different inode + encoding -> startOffset = 0 full scan).
    await writeFile(`${plain}.zst`, zstdFrame(content));
    await rm(plain);
    const round2 = await parseCodexIncremental(round1.cursors, '2026-01-01T00:00:00Z');
    assert.equal(sumTokens(round2.result.buckets), 0);

    // Move compressed rollout to archived_sessions/ and append 1 new 10-token event.
    const archiveDir = join(root, '.codex', 'archived_sessions');
    await mkdir(archiveDir, { recursive: true });
    const extraEvent = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-10-01T10:30:00Z',
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 6, output_tokens: 4 } } },
    }) + '\n';
    const archivedZst = join(archiveDir, 'rollout-large.jsonl.zst');
    await writeFile(archivedZst, zstdFrame(content + extraEvent));
    await rm(`${plain}.zst`);
    await appendFile(archivedZst, Buffer.alloc(0));

    const round3 = await parseCodexIncremental(round2.cursors, '2026-01-01T00:00:00Z');
    assert.equal(sumTokens(round3.result.buckets), 10);

    const round4 = await parseCodexIncremental(round3.cursors, '2026-01-01T00:00:00Z');
    assert.equal(sumTokens(round4.result.buckets), 0);
  } finally {
    for (const key of keys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await rm(root, { recursive: true, force: true });
  }
});
