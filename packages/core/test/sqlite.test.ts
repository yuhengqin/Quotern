import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  queryDbJson,
  readSqliteWithSnapshot,
  resetSqliteQueryCache,
  sqliteQueryCacheSize,
} from '../src/parsers/sqlite.js';

test('readSqliteWithSnapshot never retains temporary snapshot results in the query cache', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-sqlite-snap-'));
  const dbPath = join(dir, 'items.db');
  let lockDb: DatabaseSync | null = null;
  t.after(async () => {
    try { lockDb?.exec('ROLLBACK'); } catch { /* ignore */ }
    try { lockDb?.close(); } catch { /* ignore */ }
    resetSqliteQueryCache();
    await rm(dir, { recursive: true, force: true });
  });

  resetSqliteQueryCache();
  const seed = new DatabaseSync(dbPath);
  seed.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, payload TEXT)');
  const payload = 'p'.repeat(512);
  seed.exec('BEGIN');
  const insert = seed.prepare('INSERT INTO items VALUES (?, ?)');
  for (let i = 0; i < 2000; i++) insert.run(i, payload);
  seed.exec('COMMIT');
  seed.close();

  lockDb = new DatabaseSync(dbPath);
  lockDb.exec('BEGIN EXCLUSIVE');
  lockDb.prepare('UPDATE items SET payload = ? WHERE id = 0').run('q'.repeat(512));
  assert.equal(existsSync(`${dbPath}-journal`), true);

  for (let round = 0; round < 24; round++) {
    const rows = readSqliteWithSnapshot(dbPath, (snap) =>
      queryDbJson(snap, 'SELECT id, payload FROM items'),
    );
    assert.equal(rows.length, 2000);
    assert.equal(rows[0]?.payload, payload);
  }
  assert.equal(sqliteQueryCacheSize(), 0);
});

test('queryDbJson bounds regular cache entries to 64 with LRU eviction', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-sqlite-lru-'));
  const dbPath = join(dir, 'lru.db');
  t.after(async () => {
    resetSqliteQueryCache();
    await rm(dir, { recursive: true, force: true });
  });

  resetSqliteQueryCache();
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY)');
  db.exec('INSERT INTO items VALUES (1)');
  db.close();

  for (let i = 0; i < 80; i++) {
    const rows = queryDbJson(dbPath, `SELECT id, ${i} AS tag FROM items`);
    assert.equal(rows[0]?.tag, i);
  }
  assert.equal(sqliteQueryCacheSize(), 64);
});
