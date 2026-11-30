import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { parseDevecoIncremental } from '../src/parsers/deveco.js';
import { parseOpencodeIncremental } from '../src/parsers/opencode.js';
import { resetSqliteQueryCache, sqliteQueryCacheSize } from '../src/parsers/sqlite.js';
import { devecoDataDir } from '../src/paths.js';
import { isSyncSourcePresent } from '../src/sync/source-presence.js';
import { syncAll } from '../src/sync/index.js';
import { normalizeSyncSource } from '../src/sync/sources.js';
import { aggregateForIngest } from '../src/aggregate.js';
import { loadRecentBuckets } from '../src/queue/index.js';
import type { TudConfig } from '../src/types.js';

const SINCE = '2020-01-01T00:00:00.000Z';
const created = Date.parse('2026-10-10T06:50:00.000Z');
const sample = {
  role: 'assistant',
  modelID: 'deepseek-flash',
  time: { created, completed: created + 1000 },
  tokens: { total: 26253, input: 26163, output: 9, reasoning: 81, cache: { read: 0, write: 0 } },
};

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'tud-deveco-'));
  const previous = process.env.QUOTERN_DEVECO_HOME;
  const previousLegacy = process.env.AI_USAGE_DEVECO_HOME;
  delete process.env.QUOTERN_DEVECO_HOME;
  process.env.AI_USAGE_DEVECO_HOME = dir;
  const db = new DatabaseSync(join(dir, 'deveco.db'));
  db.exec(`CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, data TEXT);
    CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, path TEXT, tokens_input INTEGER);`);
  db.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run('ses_a', '/projects/harmony-app', '', 999999);
  return {
    dir,
    db,
    async close() {
      db.close();
      if (previous === undefined) delete process.env.QUOTERN_DEVECO_HOME;
      else process.env.QUOTERN_DEVECO_HOME = previous;
      if (previousLegacy === undefined) delete process.env.AI_USAGE_DEVECO_HOME;
      else process.env.AI_USAGE_DEVECO_HOME = previousLegacy;
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function message(db: DatabaseSync, id: string, data: unknown) {
  db.prepare('INSERT INTO message VALUES (?, ?, ?)').run(id, 'ses_a', JSON.stringify(data));
}
function projection(db: DatabaseSync, id: string, type: string, data: unknown) {
  db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)').run(id, 'ses_a', type, JSON.stringify(data));
}

test('DevEco reads real-shaped usage and ignores session totals and zero-token messages', async () => {
  const f = await fixture();
  try {
    message(f.db, 'msg_a', sample);
    message(f.db, 'msg_zero', { ...sample, tokens: { input: 0, output: 0 } });
    message(f.db, 'msg_user', { ...sample, role: 'user' });
    projection(f.db, 'msg_a', 'model-switched', { model: { id: 'deepseek-flash' } });
    const first = await parseDevecoIncremental({}, SINCE);
    assert.equal(first.result.eventsParsed, 1);
    const row = first.result.buckets[0]!;
    assert.equal(row.source, 'deveco');
    assert.equal(row.collector, 'deveco-code');
    assert.equal(row.model, 'deepseek-flash');
    assert.equal(row.project, 'harmony-app');
    assert.equal(row.total_tokens, 26253);
    assert.equal(row.input_tokens, 26163);
    assert.equal(row.output_tokens, 9);
    assert.equal(row.reasoning_output_tokens, 81);
    assert.equal(row.local_metrics?.requestCount, 1);
    assert.equal(isSyncSourcePresent('deveco'), true);
    assert.equal(normalizeSyncSource('deveco-code'), 'deveco');
    const ingestRows = aggregateForIngest([row]);
    assert.equal(ingestRows[0]?.source, 'deveco');
    assert.equal(ingestRows[0]?.collector, 'deveco-code');
    assert.equal((await parseDevecoIncremental(first.cursors, SINCE)).result.eventsParsed, 0);

    const increased = { ...sample, tokens: { input: 26173, output: 11, reasoning: 84, cache: { read: 4, write: 5 } } };
    f.db.prepare('UPDATE message SET data=? WHERE id=?').run(JSON.stringify(increased), 'msg_a');
    const next = await parseDevecoIncremental(first.cursors, SINCE);
    assert.equal(next.result.buckets[0]!.total_tokens, 24);
    assert.equal(next.result.buckets[0]!.cached_input_tokens, 4);
    assert.equal(next.result.buckets[0]!.cache_creation_input_tokens, 5);
    assert.equal(next.result.buckets[0]!.local_metrics?.requestCount, 0);
    assert.equal((await parseDevecoIncremental(next.cursors, SINCE)).result.eventsParsed, 0);
  } finally { await f.close(); }
});

test('DevEco counts projected calls and compaction once, with isolated OpenCode cursors', async () => {
  const f = await fixture();
  const oldOpenCode = process.env.OPENCODE_HOME;
  process.env.OPENCODE_HOME = f.dir;
  try {
    message(f.db, 'msg_a', sample);
    projection(f.db, 'msg_a', 'assistant', sample);
    projection(f.db, 'msg_compact', 'compaction', { ...sample, modelID: undefined, model: { id: 'deepseek-flash' }, tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 3, write: 4 } } });
    message(f.db, 'msg_pending', { ...sample, tokens: { input: 1, output: 1 } });
    projection(f.db, 'msg_pending', 'assistant', { time: { created } });
    const result = await parseDevecoIncremental({}, SINCE);
    assert.equal(result.result.eventsParsed, 3);
    assert.equal(result.result.buckets[0]!.total_tokens, 26275);
    assert.equal(result.result.buckets[0]!.local_metrics?.requestCount, 3);
    const open = new DatabaseSync(join(f.dir, 'opencode.db'));
    open.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)');
    message(open, 'msg_a', sample);
    open.close();
    const other = await parseOpencodeIncremental(result.cursors, SINCE);
    assert.equal(other.result.eventsParsed, 1);
    assert.equal(other.result.buckets[0]!.source, 'opencode');
    assert.equal((await parseDevecoIncremental(other.cursors, SINCE)).result.eventsParsed, 0);
  } finally {
    if (oldOpenCode === undefined) delete process.env.OPENCODE_HOME;
    else process.env.OPENCODE_HOME = oldOpenCode;
    await f.close();
  }
});

test('DevEco filters historical usage and reports unreadable schemas', async () => {
  const f = await fixture();
  try {
    message(f.db, 'msg_old', sample);
    assert.equal((await parseDevecoIncremental({}, '2026-10-11T00:00:00Z')).result.eventsParsed, 0);
    f.db.exec('DROP TABLE message; DROP TABLE session_message;');
    const result = await parseDevecoIncremental({}, SINCE);
    assert.equal(result.result.skipped, true);
    assert.match(result.result.error!, /no supported message tables/);
  } finally { await f.close(); }
});

test('DevEco waits for a timestamp before advancing message totals', async () => {
  const f = await fixture();
  try {
    const pendingMessage = {
      ...sample,
      time: undefined,
    };
    message(f.db, 'msg_pending_time', pendingMessage);

    const pendingResult = await parseDevecoIncremental({}, SINCE);
    assert.equal(pendingResult.result.eventsParsed, 0);

    f.db.prepare('UPDATE message SET data = ? WHERE id = ?').run(
      JSON.stringify(sample),
      'msg_pending_time',
    );

    const completedResult = await parseDevecoIncremental(pendingResult.cursors, SINCE);
    assert.equal(completedResult.result.eventsParsed, 1);
    assert.equal(completedResult.result.buckets[0]!.total_tokens, 26253);
  } finally {
    await f.close();
  }
});

test('DevEco synchronizes into the local queue once', async () => {
  const f = await fixture();
  try {
    message(f.db, 'msg_a', sample);
    const dataDir = join(f.dir, 'usage');
    const config: TudConfig = { deviceId: 'device', hostname: 'test', dataDir, statsSince: SINCE };
    const first = await syncAll(dataDir, config, 'deveco');
    assert.equal(first[0]!.eventsParsed, 1);
    const second = await syncAll(dataDir, config, 'deveco');
    assert.equal(second[0]!.eventsParsed, 0);
    const rows = await loadRecentBuckets(dataDir, SINCE);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.total_tokens, 26253);
  } finally { await f.close(); }
});

test('DevEco supports XDG data roots and an explicit collector override', () => {
  const old = process.env.AI_USAGE_DEVECO_HOME;
  const oldQ = process.env.QUOTERN_DEVECO_HOME;
  const xdg = process.env.XDG_DATA_HOME;
  try {
    delete process.env.QUOTERN_DEVECO_HOME;
    delete process.env.AI_USAGE_DEVECO_HOME;
    process.env.XDG_DATA_HOME = join(tmpdir(), 'xdg-data');
    assert.equal(devecoDataDir(), join(tmpdir(), 'xdg-data', 'deveco'));
    process.env.QUOTERN_DEVECO_HOME = join(tmpdir(), 'custom-deveco');
    assert.equal(devecoDataDir(), join(tmpdir(), 'custom-deveco'));
  } finally {
    if (old === undefined) delete process.env.AI_USAGE_DEVECO_HOME;
    else process.env.AI_USAGE_DEVECO_HOME = old;
    if (oldQ === undefined) delete process.env.QUOTERN_DEVECO_HOME;
    else process.env.QUOTERN_DEVECO_HOME = oldQ;
    if (xdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = xdg;
  }
});

test('DevEco falls back to a SQLite snapshot under lock without reading uncommitted rows or leaking cache', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-deveco-lock-'));
  const previous = process.env.QUOTERN_DEVECO_HOME;
  const previousLegacy = process.env.AI_USAGE_DEVECO_HOME;
  delete process.env.QUOTERN_DEVECO_HOME;
  process.env.AI_USAGE_DEVECO_HOME = dir;
  let lockDb: DatabaseSync | null = null;
  t.after(async () => {
    try { lockDb?.exec('ROLLBACK'); } catch { /* already rolled back */ }
    try { lockDb?.close(); } catch { /* ignore */ }
    if (previous === undefined) delete process.env.QUOTERN_DEVECO_HOME;
    else process.env.QUOTERN_DEVECO_HOME = previous;
    if (previousLegacy === undefined) delete process.env.AI_USAGE_DEVECO_HOME;
    else process.env.AI_USAGE_DEVECO_HOME = previousLegacy;
    resetSqliteQueryCache();
    await rm(dir, { recursive: true, force: true });
  });

  resetSqliteQueryCache();
  const dbPath = join(dir, 'deveco.db');
  const seedDb = new DatabaseSync(dbPath);
  seedDb.exec('PRAGMA page_size = 1024');
  seedDb.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)');
  for (let i = 0; i < 48; i++) {
    seedDb.prepare('INSERT INTO message VALUES (?, ?, ?)').run(
      `msg_lock_${String(i).padStart(3, '0')}`,
      'ses_a',
      JSON.stringify({
        role: 'assistant',
        modelID: 'deepseek-flash',
        time: { created, completed: created + 1000 },
        tokens: { input: 148, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        pad: 'a'.repeat(400),
      }),
    );
  }
  seedDb.close();

  // Dirty-page spill inside an uncommitted exclusive rollback-journal transaction.
  lockDb = new DatabaseSync(dbPath);
  lockDb.exec('PRAGMA cache_size = 2');
  lockDb.exec('BEGIN EXCLUSIVE');
  for (let i = 0; i < 48; i++) {
    const input = i < 47 ? 1185 : 1179; // 47 * 1185 + 1179 = 56,874 uncommitted
    lockDb.prepare('UPDATE message SET data = ? WHERE id = ?').run(
      JSON.stringify({
        role: 'assistant',
        modelID: 'deepseek-flash',
        time: { created, completed: created + 1000 },
        tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        pad: 'b'.repeat(400),
      }),
      `msg_lock_${String(i).padStart(3, '0')}`,
    );
  }
  assert.equal(existsSync(`${dbPath}-journal`), true);

  const lockedResult = await parseDevecoIncremental({}, SINCE);
  assert.equal(lockedResult.result.skipped, undefined);
  assert.equal(lockedResult.result.eventsParsed, 48);
  assert.equal(lockedResult.result.buckets[0]!.total_tokens, 7104);
  assert.equal(sqliteQueryCacheSize(), 0);

  lockDb.exec('ROLLBACK');
  lockDb.close();
  lockDb = null;

  const afterRollback = await parseDevecoIncremental(lockedResult.cursors, SINCE);
  assert.equal(afterRollback.result.eventsParsed, 0);
});

test('DevEco skips locked MEMORY-journal databases without reading uncommitted dirty pages', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-deveco-mem-lock-'));
  const previous = process.env.QUOTERN_DEVECO_HOME;
  const previousLegacy = process.env.AI_USAGE_DEVECO_HOME;
  delete process.env.QUOTERN_DEVECO_HOME;
  process.env.AI_USAGE_DEVECO_HOME = dir;
  let lockDb: DatabaseSync | null = null;
  t.after(async () => {
    try { lockDb?.exec('ROLLBACK'); } catch { /* already rolled back */ }
    try { lockDb?.close(); } catch { /* ignore */ }
    if (previous === undefined) delete process.env.QUOTERN_DEVECO_HOME;
    else process.env.QUOTERN_DEVECO_HOME = previous;
    if (previousLegacy === undefined) delete process.env.AI_USAGE_DEVECO_HOME;
    else process.env.AI_USAGE_DEVECO_HOME = previousLegacy;
    resetSqliteQueryCache();
    await rm(dir, { recursive: true, force: true });
  });

  resetSqliteQueryCache();
  const dbPath = join(dir, 'deveco.db');
  const seedDb = new DatabaseSync(dbPath);
  seedDb.exec('PRAGMA page_size = 1024');
  seedDb.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)');
  for (let i = 0; i < 48; i++) {
    seedDb.prepare('INSERT INTO message VALUES (?, ?, ?)').run(
      `msg_mem_${String(i).padStart(3, '0')}`,
      'ses_a',
      JSON.stringify({
        role: 'assistant',
        modelID: 'deepseek-flash',
        time: { created, completed: created + 1000 },
        tokens: { input: 148, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        pad: 'a'.repeat(400),
      }),
    );
  }
  seedDb.close();

  lockDb = new DatabaseSync(dbPath);
  lockDb.exec('PRAGMA journal_mode = MEMORY');
  lockDb.exec('PRAGMA cache_size = 2');
  lockDb.exec('BEGIN EXCLUSIVE');
  for (let i = 0; i < 48; i++) {
    const input = i < 47 ? 1185 : 1179; // 47 * 1185 + 1179 = 56,874 uncommitted
    lockDb.prepare('UPDATE message SET data = ? WHERE id = ?').run(
      JSON.stringify({
        role: 'assistant',
        modelID: 'deepseek-flash',
        time: { created, completed: created + 1000 },
        tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        pad: 'b'.repeat(400),
      }),
      `msg_mem_${String(i).padStart(3, '0')}`,
    );
  }
  assert.equal(existsSync(`${dbPath}-journal`), false);
  assert.equal(existsSync(`${dbPath}-wal`), false);

  const lockedResult = await parseDevecoIncremental({}, SINCE);
  assert.equal(lockedResult.result.skipped, true);
  assert.equal(lockedResult.result.eventsParsed, 0);
  assert.equal(lockedResult.result.buckets.length, 0);
  assert.equal(sqliteQueryCacheSize(), 0);

  lockDb.exec('ROLLBACK');
  lockDb.close();
  lockDb = null;

  const afterRollback = await parseDevecoIncremental(lockedResult.cursors, SINCE);
  assert.equal(afterRollback.result.skipped, undefined);
  assert.equal(afterRollback.result.eventsParsed, 48);
  assert.equal(afterRollback.result.buckets[0]!.total_tokens, 7104);
});

test('DevEco ignores stale PERSIST and TRUNCATE journals when a second connection writes in MEMORY mode', async (t) => {
  for (const priorMode of ['PERSIST', 'TRUNCATE'] as const) {
    const dir = await mkdtemp(join(tmpdir(), `tud-deveco-${priorMode.toLowerCase()}-mem-`));
    const previous = process.env.QUOTERN_DEVECO_HOME;
    const previousLegacy = process.env.AI_USAGE_DEVECO_HOME;
    delete process.env.QUOTERN_DEVECO_HOME;
    process.env.AI_USAGE_DEVECO_HOME = dir;
    let lockDb: DatabaseSync | null = null;
    t.after(async () => {
      try { lockDb?.exec('ROLLBACK'); } catch { /* already rolled back */ }
      try { lockDb?.close(); } catch { /* ignore */ }
      if (previous === undefined) delete process.env.QUOTERN_DEVECO_HOME;
      else process.env.QUOTERN_DEVECO_HOME = previous;
      if (previousLegacy === undefined) delete process.env.AI_USAGE_DEVECO_HOME;
      else process.env.AI_USAGE_DEVECO_HOME = previousLegacy;
      resetSqliteQueryCache();
      await rm(dir, { recursive: true, force: true });
    });

    resetSqliteQueryCache();
    const dbPath = join(dir, 'deveco.db');
    const seedDb = new DatabaseSync(dbPath);
    seedDb.exec('PRAGMA page_size = 1024');
    seedDb.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)');
    for (let i = 0; i < 48; i++) {
      seedDb.prepare('INSERT INTO message VALUES (?, ?, ?)').run(
        `msg_${priorMode}_${String(i).padStart(3, '0')}`,
        'ses_a',
        JSON.stringify({
          role: 'assistant',
          modelID: 'deepseek-flash',
          time: { created, completed: created + 1000 },
          tokens: { input: 148, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          pad: 'a'.repeat(400),
        }),
      );
    }
    // Open the second connection in MEMORY mode first, then let the first connection commit with
    // PERSIST/TRUNCATE so its inactive -journal file remains on disk while MEMORY writes occur.
    lockDb = new DatabaseSync(dbPath);
    lockDb.exec('PRAGMA journal_mode = MEMORY');
    lockDb.exec('PRAGMA cache_size = 2');

    seedDb.exec(`PRAGMA journal_mode = ${priorMode}`);
    seedDb.exec('BEGIN IMMEDIATE');
    seedDb.prepare('INSERT OR REPLACE INTO message VALUES (?, ?, ?)').run(
      `msg_${priorMode}_000`,
      'ses_a',
      JSON.stringify({
        role: 'assistant',
        modelID: 'deepseek-flash',
        time: { created, completed: created + 1000 },
        tokens: { input: 148, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        pad: 'a'.repeat(400),
      }),
    );
    seedDb.exec('COMMIT');
    seedDb.close();
    assert.equal(existsSync(`${dbPath}-journal`), true);

    // Second connection writes dirty uncommitted pages using MEMORY journal mode.
    lockDb.exec('BEGIN EXCLUSIVE');
    for (let i = 0; i < 48; i++) {
      const input = i < 47 ? 1185 : 1179; // 56,874 uncommitted
      lockDb.prepare('UPDATE message SET data = ? WHERE id = ?').run(
        JSON.stringify({
          role: 'assistant',
          modelID: 'deepseek-flash',
          time: { created, completed: created + 1000 },
          tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          pad: 'b'.repeat(400),
        }),
        `msg_${priorMode}_${String(i).padStart(3, '0')}`,
      );
    }
    assert.equal(existsSync(`${dbPath}-journal`), true);

    const lockedResult = await parseDevecoIncremental({}, SINCE);
    assert.equal(lockedResult.result.skipped, true);
    assert.equal(lockedResult.result.eventsParsed, 0);
    assert.equal(lockedResult.result.buckets.length, 0);

    lockDb.exec('ROLLBACK');
    lockDb.close();
    lockDb = null;

    const afterRollback = await parseDevecoIncremental(lockedResult.cursors, SINCE);
    assert.equal(afterRollback.result.skipped, undefined);
    assert.equal(afterRollback.result.eventsParsed, 48);
    assert.equal(afterRollback.result.buckets[0]!.total_tokens, 7104);
  }
});
