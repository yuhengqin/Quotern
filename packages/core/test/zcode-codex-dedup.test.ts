import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { isolateAgentHome } from './platform-fixtures.js';

import { createDataBackup, restoreDataBackup } from '../src/backup.js';
import { parseCodexIncremental } from '../src/parsers/codex.js';
import { parseZcodeIncremental } from '../src/parsers/zcode.js';
import { computeTokens } from '../src/pricing/index.js';
import { appendBuckets, clearCursors, loadBucketsForRange, loadCursors, resetCursorsCache, saveCursors } from '../src/queue/index.js';
import { readUsageTrace } from '../src/usage-history.js';
import { syncCodex, syncZcode } from '../src/sync/index.js';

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

    // Upgrade from a legacy 50,000-entry capped cursor (u-0 dropped, u-1..u-50000 kept):
    // via syncZcode fullRescan replacement, queue stays 500,010 instead of jumping to 500,020, while new row u-50001 still emits +10.
    const upgradeDataDir = await mkdtemp(join(tmpdir(), 'quotern-zcode-upgrade-sync-'));
    try {
      const since = '2026-01-01T00:00:00Z';
      const cfg = { deviceId: 'test', hostname: 'test-host', dataDir: upgradeDataDir, statsSince: since, localCollectSince: since };
      await appendBuckets(upgradeDataDir, round1.result.buckets);
      const legacyTrimmedMessages: Record<string, { lastTotals: { input_tokens: number; cached_input_tokens: number; cache_creation_input_tokens: number; output_tokens: number; reasoning_output_tokens: number; total_tokens: number } }> = {};
      for (let i = 1; i < 50_001; i++) {
        legacyTrimmedMessages[`usage|s-${i}|u-${i}`] = {
          lastTotals: {
            input_tokens: 6,
            cached_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 4,
            reasoning_output_tokens: 0,
            total_tokens: 10,
          },
        };
      }
      await saveCursors(upgradeDataDir, { zcode: { messages: legacyTrimmedMessages } } as never);
      await syncZcode(upgradeDataDir, cfg);
      assert.equal((await loadBucketsForRange(upgradeDataDir, since)).reduce((s, b) => s + computeTokens(b), 0), 500_010);

      const dbAppend = new DatabaseSync(join(dbDir, 'db.sqlite'));
      dbAppend.prepare('INSERT INTO model_usage VALUES (?, ?, NULL, ?, ?, ?, 6, 4, 0, 0, 0, 10)').run(
        'u-50001',
        's-50001',
        'glm-4.7',
        ts,
        ts,
      );
      dbAppend.close();
      await syncZcode(upgradeDataDir, cfg);
      assert.equal((await loadBucketsForRange(upgradeDataDir, since)).reduce((s, b) => s + computeTokens(b), 0), 500_020);
    } finally {
      await rm(upgradeDataDir, { recursive: true, force: true });
    }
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

test('Codex counts new events when a no-sessionId file is replaced at the same path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'quotern-codex-nometa-replace-'));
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
    const target = join(sessionsDir, 'no-session-meta.jsonl');

    const firstContent = [
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-10-01T10:00:00Z',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 7, output_tokens: 3 } } },
      }),
    ].join('\n') + '\n';
    await writeFile(target, firstContent, 'utf8');

    const round1 = await parseCodexIncremental({}, '2026-01-01T00:00:00Z');
    assert.equal(sumTokens(round1.result.buckets), 10);

    // Compressing the exact same no-sessionId file must NOT double-count.
    await writeFile(`${target}.zst`, zstdFrame(firstContent));
    await rm(target);
    const compressed = await parseCodexIncremental(round1.cursors, '2026-01-01T00:00:00Z');
    assert.equal(sumTokens(compressed.result.buckets), 0);

    // Replacing the same logical path with a completely different anonymous file (new inode + 20 tokens)
    // must ingest all 20 new tokens rather than skipping index 1.
    const replacementContent = [
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-10-01T11:00:00Z',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 12, output_tokens: 8 } } },
      }),
    ].join('\n') + '\n';
    await rm(`${target}.zst`);
    await writeFile(target, replacementContent, 'utf8');

    const replaced = await parseCodexIncremental(compressed.cursors, '2026-01-01T00:00:00Z');
    assert.equal(sumTokens(replaced.result.buckets), 20);

    const idle = await parseCodexIncremental(replaced.cursors, '2026-01-01T00:00:00Z');
    assert.equal(sumTokens(idle.result.buckets), 0);
  } finally {
    for (const key of keys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('syncZcode does not double-count 10 tokens when DB is temporarily unavailable on first round after cursor reset', async () => {
  const root = await mkdtemp(join(tmpdir(), 'quotern-zcode-empty-reset-'));
  const previousZcodeHome = process.env.ZCODE_HOME;
  try {
    const dbDir = join(root, 'zcode', 'cli', 'db');
    const dataDir = join(root, 'data');
    await mkdir(dbDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const dbFile = join(dbDir, 'db.sqlite');
    const hiddenDbFile = join(dbDir, 'db.sqlite.offline');
    const db = new DatabaseSync(dbFile);
    db.exec(`
      CREATE TABLE message (id TEXT PRIMARY KEY, data TEXT);
      CREATE TABLE model_usage (
        id TEXT PRIMARY KEY, session_id TEXT, assistant_message_id TEXT, model_id TEXT,
        started_at INTEGER, completed_at INTEGER, input_tokens INTEGER, output_tokens INTEGER,
        reasoning_tokens INTEGER, cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER,
        computed_total_tokens INTEGER
      );
    `);
    const ts = Date.parse('2026-10-01T10:00:00Z');
    db.prepare('INSERT INTO model_usage VALUES (?, ?, NULL, ?, ?, ?, 6, 4, 0, 0, 0, 10)')
      .run('u-1', 's-1', 'glm-4.7', ts, ts);
    db.close();

    process.env.ZCODE_HOME = join(root, 'zcode');
    const since = '2026-01-01T00:00:00Z';
    const cfg = { deviceId: 'test', hostname: 'test-host', dataDir, statsSince: since, localCollectSince: since };

    await syncZcode(dataDir, cfg);
    assert.equal((await loadBucketsForRange(dataDir, since)).reduce((s, b) => s + computeTokens(b), 0), 10);

    // Clear cursors.json while DB is temporarily missing, sync once, then restore DB and sync again: must remain 10 (not 20).
    await clearCursors(dataDir);
    await rename(dbFile, hiddenDbFile);
    await syncZcode(dataDir, cfg);
    await rename(hiddenDbFile, dbFile);
    await syncZcode(dataDir, cfg);

    assert.equal((await loadBucketsForRange(dataDir, since)).reduce((s, b) => s + computeTokens(b), 0), 10);
  } finally {
    if (previousZcodeHome === undefined) delete process.env.ZCODE_HOME;
    else process.env.ZCODE_HOME = previousZcodeHome;
    await rm(root, { recursive: true, force: true });
  }
});

test('Codex upgrading from legacy cursor without countedHash avoids double-counting after tail append and compression', async () => {
  const root = await mkdtemp(join(tmpdir(), 'quotern-codex-legacy-tail-zst-'));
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
    const filePath = join(sessionsDir, 'legacy-anon.jsonl');
    const line1 = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-10-01T10:00:00Z',
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 7, output_tokens: 3 } } },
    }) + '\n';
    await writeFile(filePath, line1, 'utf8');
    const st = await stat(filePath);

    // Seed pre-countedHash legacy cursor after ingesting line1 (10 tokens).
    const legacyCursor = {
      codex: {
        meteringVersion: 2 as const,
        seenHashes: [],
        sessionIndex: {},
        files: {
          [filePath]: {
            encoding: 'jsonl' as const,
            physicalSize: st.size,
            mtimeMs: st.mtimeMs,
            inode: st.ino,
            offset: Buffer.byteLength(line1, 'utf8'),
            tokenCountSeen: 1,
            prevTotal: {},
            lastModel: 'gpt-5.4',
            meta: {
              sessionId: null,
              forkedFromId: null,
              sessionProject: 'unknown',
              tokenCountRecords: 1,
              size: st.size,
            },
          },
        },
      },
    };

    const line2 = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-10-01T10:30:00Z',
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 14, output_tokens: 6 } } },
    }) + '\n';
    await appendFile(filePath, line2, 'utf8');

    const tailRound = await parseCodexIncremental(legacyCursor, '2026-01-01T00:00:00Z');
    assert.equal(sumTokens(tailRound.result.buckets), 20);

    await writeFile(`${filePath}.zst`, zstdFrame(line1 + line2));
    await rm(filePath);
    const compressedRound = await parseCodexIncremental(tailRound.cursors, '2026-01-01T00:00:00Z');
    assert.equal(sumTokens(compressedRound.result.buckets), 0);
  } finally {
    for (const key of keys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('ZCode legacy 50k cursor captures an earlier message backfilled with +10 tokens on upgrade', async () => {
  const root = await mkdtemp(join(tmpdir(), 'quotern-zcode-legacy-backfill-'));
  const previousZcodeHome = process.env.ZCODE_HOME;
  try {
    const dbDir = join(root, 'zcode', 'cli', 'db');
    const dataDir = join(root, 'data');
    await mkdir(dbDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const db = new DatabaseSync(join(dbDir, 'db.sqlite'));
    db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)');
    const ts = Date.parse('2026-10-01T10:00:00Z');
    db.exec('BEGIN');
    const insert = db.prepare('INSERT INTO message VALUES (?, ?, ?)');
    // Earlier row (rowid 1) initially had 0 tokens; rows 1..50,000 had 10 tokens each (500,000 total).
    insert.run(
      'm-early',
      's-early',
      JSON.stringify({
        id: 'm-early',
        sessionID: 's-early',
        role: 'assistant',
        modelID: 'glm-4.7',
        providerID: 'zhipu',
        time: { created: ts, completed: ts },
        tokens: {},
      }),
    );
    const seedCursorMessages: Record<string, { lastTotals: { input_tokens: number; cached_input_tokens: number; cache_creation_input_tokens: number; output_tokens: number; reasoning_output_tokens: number; total_tokens: number } }> = {};
    for (let i = 1; i <= 50_000; i++) {
      insert.run(
        `m-${i}`,
        `s-${i}`,
        JSON.stringify({
          id: `m-${i}`,
          sessionID: `s-${i}`,
          role: 'assistant',
          modelID: 'glm-4.7',
          providerID: 'zhipu',
          time: { created: ts, completed: ts },
          tokens: { input: 6, output: 4, reasoning: 0, cache: { read: 0, write: 0 }, total: 10 },
        }),
      );
      seedCursorMessages[`s-${i}|m-${i}`] = {
        lastTotals: {
          input_tokens: 6,
          cached_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: 4,
          reasoning_output_tokens: 0,
          total_tokens: 10,
        },
      };
    }
    db.exec('COMMIT');

    process.env.ZCODE_HOME = join(root, 'zcode');
    const since = '2026-01-01T00:00:00Z';
    const cfg = { deviceId: 'test', hostname: 'test-host', dataDir, statsSince: since, localCollectSince: since };

    // Initial queue holds the 500,000 tokens matching legacy 50k cursor.
    await syncZcode(dataDir, cfg);
    assert.equal((await loadBucketsForRange(dataDir, since)).reduce((s, b) => s + computeTokens(b), 0), 500_000);

    // Put legacy cursor (50,000 entries, no cursorVersion) in place and backfill m-early with 10 tokens.
    await saveCursors(dataDir, { zcode: { messages: seedCursorMessages } } as never);
    db.prepare('UPDATE message SET data = ? WHERE id = ?').run(
      JSON.stringify({
        id: 'm-early',
        sessionID: 's-early',
        role: 'assistant',
        modelID: 'glm-4.7',
        providerID: 'zhipu',
        time: { created: ts, completed: ts },
        tokens: { input: 6, output: 4, reasoning: 0, cache: { read: 0, write: 0 }, total: 10 },
      }),
      'm-early',
    );
    db.close();

    await syncZcode(dataDir, cfg);
    assert.equal((await loadBucketsForRange(dataDir, since)).reduce((s, b) => s + computeTokens(b), 0), 500_010);

    await syncZcode(dataDir, cfg);
    assert.equal((await loadBucketsForRange(dataDir, since)).reduce((s, b) => s + computeTokens(b), 0), 500_010);
  } finally {
    if (previousZcodeHome === undefined) delete process.env.ZCODE_HOME;
    else process.env.ZCODE_HOME = previousZcodeHome;
    await rm(root, { recursive: true, force: true });
  }
});

test('Codex legacy cursor without countedHash ingests a different replacement .zst file and backfills idle .jsonl hash', async () => {
  const root = await mkdtemp(join(tmpdir(), 'quotern-codex-legacy-zst-replace-'));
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
    const fileA = join(sessionsDir, 'legacy-anon-replace.jsonl');
    const lineA = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-10-01T10:00:00Z',
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 7, output_tokens: 3 } } },
    }) + '\n';
    await writeFile(fileA, lineA, 'utf8');
    const stA = await stat(fileA);

    const fileB = join(sessionsDir, 'legacy-anon-idle.jsonl');
    await writeFile(fileB, lineA, 'utf8');
    const stB = await stat(fileB);

    const makeLegacyFileCursor = (s: typeof stA, raw: string) => ({
      encoding: 'jsonl' as const,
      physicalSize: s.size,
      mtimeMs: s.mtimeMs,
      inode: s.ino,
      offset: Buffer.byteLength(raw, 'utf8'),
      tokenCountSeen: 1,
      prevTotal: {},
      lastModel: 'gpt-5.4',
      meta: {
        sessionId: null,
        forkedFromId: null,
        sessionProject: 'unknown',
        tokenCountRecords: 1,
        size: s.size,
      },
    });

    const legacyCursors = {
      codex: {
        meteringVersion: 2 as const,
        seenHashes: [],
        sessionIndex: {},
        files: {
          [fileA]: makeLegacyFileCursor(stA, lineA),
          [fileB]: makeLegacyFileCursor(stB, lineA),
        },
      },
    };

    // Replace fileA with a completely different .jsonl.zst (20 tokens) WITHOUT an intermediate poll: must emit all 20 tokens.
    const replacementLine = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-10-01T11:00:00Z',
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 12, output_tokens: 8 } } },
    }) + '\n';
    await writeFile(`${fileA}.zst`, zstdFrame(replacementLine));
    await rm(fileA);

    // Keep fileB untouched so the same round backfills fileB's countedHash.
    const round1 = await parseCodexIncremental(legacyCursors, '2026-01-01T00:00:00Z');
    assert.equal(sumTokens(round1.result.buckets), 20);
    assert.ok(round1.cursors.codex?.files[fileB]?.countedHash);

    // Subsequent compression of untouched fileB must emit 0 tokens thanks to backfilled countedHash.
    await writeFile(`${fileB}.zst`, zstdFrame(lineA));
    await rm(fileB);
    const round2 = await parseCodexIncremental(round1.cursors, '2026-01-01T00:00:00Z');
    assert.equal(sumTokens(round2.result.buckets), 0);
  } finally {
    for (const key of keys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy ZCode rescan accepts a smaller database and does not add a missing bucket twice on return', async t => {
  const root = await mkdtemp(join(tmpdir(), 'quotern-zcode-return-'));
  const prev = process.env.ZCODE_HOME;
  process.env.ZCODE_HOME = root;
  let db: DatabaseSync | undefined;
  t.after(async () => {
    if (prev === undefined) delete process.env.ZCODE_HOME; else process.env.ZCODE_HOME = prev;
    // Windows requires the database handle to be closed before removing the fixture.
    db?.close();
    await rm(root, { recursive: true, force: true });
  });
  const dataDir = join(root, 'data'), dir = join(root, 'cli/db');
  await mkdir(dir, { recursive: true });
  await mkdir(dataDir);
  db = new DatabaseSync(join(dir, 'db.sqlite'));
  db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)');
  const insert = db.prepare('INSERT INTO message VALUES (?, ?, ?)');
  const add = (id: string, hour: string, input: number) => insert.run(id, 's',
    JSON.stringify({ role: 'assistant', modelID: 'm', providerID: 'zhipu', time: { created: Date.parse('2026-10-01T' + hour + ':00:00Z') }, tokens: { input } }));
  add('one', '10', 10);
  add('two', '10', 20);
  add('three', '11', 30);
  const since = '2026-01-01T00:00:00.000Z';
  const cfg = { dataDir, deviceId: 'fixture', hostname: 'fixture', statsSince: since };
  await writeFile(join(dataDir, 'config.json'), JSON.stringify(cfg));
  const sync = async () => {
    resetCursorsCache(dataDir);
    await syncZcode(dataDir, cfg);
    return (await loadBucketsForRange(dataDir, since)).reduce((sum, row) => sum + computeTokens(row), 0);
  };
  assert.equal(await sync(), 60);
  const { messages } = (await loadCursors(dataDir)).zcode!;
  for (let i = 3; i < 50_000; i++) messages!['s|old-' + i] = messages!['s|one']!;
  await saveCursors(dataDir, { zcode: { messages } });
  db.exec("DELETE FROM message WHERE id != 'one'");
  assert.equal(await sync(), 40, 'the untouched hour remains, the overlapping hour can shrink');
  assert.equal(await sync(), 40);
  const restored = join(root, 'restored');
  await restoreDataBackup(await createDataBackup(dataDir), restored);
  add('two', '10', 20);
  add('three', '11', 30);
  await syncZcode(restored, { ...cfg, dataDir: restored });
  assert.equal((await loadBucketsForRange(restored, since)).reduce((sum, row) => sum + computeTokens(row), 0), 60);
  assert.equal(await sync(), 60, 'a returning hour is not an increment on top of its retained history');
  assert.equal(await sync(), 60);
  await clearCursors(dataDir);
  assert.equal(await sync(), 60);
  const trace = await readUsageTrace(dataDir, { all: true }, { now: new Date('2026-10-02') });
  assert.ok(trace.records.some(r => r.revisions.some(v => v.deltaTokens === -20 && v.changes.includes('evidence'))));
});

test('legacy anonymous Codex archive replaces an overlap once without losing another session in the bucket', async t => {
  const root = await mkdtemp(join(tmpdir(), 'quotern-codex-archive-'));
  const keys = ['HOME', 'USERPROFILE', 'CODEX_HOME', 'AI_USAGE_CODEX_HOME'] as const;
  const env = keys.map(key => [key, process.env[key]] as const);
  process.env.HOME = process.env.USERPROFILE = root;
  process.env.CODEX_HOME = process.env.AI_USAGE_CODEX_HOME = join(root, '.codex');
  t.after(async () => {
    for (const [key, value] of env) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const sessions = join(root, '.codex/sessions'), archive = join(root, '.codex/archived_sessions');
  const dataDir = join(root, 'data'), path = join(sessions, 'legacy.jsonl');
  for (const dir of [sessions, archive, dataDir]) await mkdir(dir, { recursive: true });
  const since = '2026-01-01T00:00:00.000Z';
  const cfg = { dataDir, deviceId: 'fixture', hostname: 'fixture', statsSince: since };
  await writeFile(join(dataDir, 'config.json'), JSON.stringify(cfg));
  const line = (input_tokens: number, second = 0) => JSON.stringify({
    type: 'event_msg', timestamp: '2026-10-01T10:00:0' + second + 'Z',
    payload: { type: 'token_count', info: { last_token_usage: { input_tokens, output_tokens: 0 } } },
  }) + '\n';
  await writeFile(path, line(10));
  await writeFile(join(sessions, 'peer.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id: 'peer' } }) + '\n' + JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5' } }) + '\n' + line(7));
  const sync = async () => {
    resetCursorsCache(dataDir);
    await syncCodex(dataDir, cfg);
    return readUsageTrace(dataDir, { all: true }, { now: new Date('2026-10-02') });
  };
  assert.equal((await sync()).summary.tokens, 17);
  const old = await loadCursors(dataDir);
  delete old.codex!.files[path]!.countedHash;
  await saveCursors(dataDir, old);
  const zip = join(archive, 'legacy.jsonl.zst');
  await writeFile(zip, zstdFrame(line(10) + line(3, 1)));
  await rm(path);
  const first = await sync();
  assert.equal(first.summary.tokens, 20);
  assert.equal(first.attribution.withSessionTokens, 7);
  assert.equal(first.issues.count, 0);
  assert.equal((await sync()).summary.tokens, 20);
  const legacy = await loadCursors(dataDir);
  delete legacy.codex!.files[zip.slice(0, -4)]!.countedHash;
  delete legacy.codex!.meteringVersion;
  await saveCursors(dataDir, legacy);
  await writeFile(zip, zstdFrame(line(4)));
  const changed = await sync();
  assert.equal(changed.summary.tokens, 11);
  assert.equal(changed.issues.count, 0);
  assert.equal((await sync()).summary.tokens, 11);
  await clearCursors(dataDir);
  assert.equal((await sync()).summary.tokens, 11);
});

test('Codex 匿名日志回放期间缺席的同桶文件，恢复时重读一次，随后可继续增量采集', async t => {
  const root = await mkdtemp(join(tmpdir(), 'quotern-codex-return-'));
  const restore = isolateAgentHome(root);
  t.after(async () => {
    restore();
    await rm(root, { recursive: true, force: true });
  });
  const home = join(root, '.codex');
  const sessions = join(home, 'sessions'), dataDir = join(root, 'data');
  await mkdir(sessions, { recursive: true });
  await mkdir(dataDir);
  const since = '2026-10-01T00:00:00.000Z';
  const cfg = { dataDir, deviceId: 'fixture', hostname: 'fixture', statsSince: since };
  const first = join(sessions, 'first.jsonl'), peer = join(sessions, 'peer.jsonl'), offline = join(root, 'absent');
  const line = (n: number) => JSON.stringify({ type: 'event_msg', timestamp: '2026-10-01T10:01:00.000Z',
    payload: { type: 'token_count', info: { last_token_usage: { input_tokens: n, output_tokens: 0 } } } }) + '\n';
  const total = async (dir = dataDir) => {
    resetCursorsCache(dir);
    await syncCodex(dir, { ...cfg, dataDir: dir });
    return (await loadBucketsForRange(dir, since)).reduce((sum, row) => sum + computeTokens(row), 0);
  };
  await writeFile(first, line(10));
  await writeFile(peer, line(41));
  assert.equal(await total(), 51);
  const old = await loadCursors(dataDir);
  delete old.codex!.files[first]!.countedHash;
  await saveCursors(dataDir, old);
  await rename(peer, offline);
  await writeFile(first + '.zst', zstdFrame(line(7)));
  await rm(first);
  assert.equal(await total(), 7);
  assert.equal(await total(), 7);
  const restored = join(root, 'restored');
  await restoreDataBackup(await createDataBackup(dataDir), restored);
  await rename(offline, peer);
  assert.equal(await total(restored), 48);
  assert.equal(await total(), 48);
  assert.equal(await total(), 48);
  await appendFile(peer, line(3));
  assert.equal(await total(), 51);
  assert.equal(await total(), 51);
});
