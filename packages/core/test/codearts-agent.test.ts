import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';

import { resetSqliteQueryCache } from '../src/parsers/sqlite.js';
import { parseCodeartsAgentIncremental } from '../src/parsers/codearts-agent.js';
import { syncAll } from '../src/sync/index.js';
import { loadRecentBuckets } from '../src/queue/index.js';
import type { TudConfig } from '../src/types.js';

const SINCE = '2026-07-01T00:00:00.000Z';
const CREATED = Date.parse('2026-07-25T09:00:00.000Z');
const ROOT = '/tmp/codearts-fixture';

function writeDb(dbPath: string, fn: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(dbPath);
  try {
    fn(db);
  } finally {
    db.close();
  }
  resetSqliteQueryCache();
}

async function createFixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-codearts-'));
  const dbPath = join(dir, 'opencode.db');
  const prevDb = process.env.CODEARTS_AGENT_DB;
  process.env.CODEARTS_AGENT_DB = dbPath;
  t.after(async () => {
    if (prevDb === undefined) delete process.env.CODEARTS_AGENT_DB;
    else process.env.CODEARTS_AGENT_DB = prevDb;
    resetSqliteQueryCache();
    await rm(dir, { recursive: true, force: true });
  });
  writeDb(dbPath, (db) => {
    db.exec(`CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, data TEXT);`);
  });
  return { dir, dbPath };
}

test('CodeArts Agent prefers valid v2 rows over legacy rows without double counting and avoids timestamp poisoning', async (t) => {
  const { dir, dbPath } = await createFixture(t);
  writeDb(dbPath, (db) => {
    // Same msg in both legacy & v2 tables: v2 must replace legacy without double counting.
    db.prepare('INSERT INTO message VALUES (?, ?, ?)').run(
      'm1',
      'ses1',
      JSON.stringify({
        role: 'assistant',
        modelID: 'deepseek-r1',
        time: { created: CREATED, completed: CREATED },
        tokens: { input: 30, output: 10, reasoning: 3, cache: { read: 5, write: 2 } },
        path: { root: ROOT },
      }),
    );
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)').run(
      'm1',
      'ses1',
      'assistant',
      JSON.stringify({
        model: { id: 'deepseek-r1' },
        time: { created: CREATED, completed: CREATED },
        tokens: { input: 30, output: 10, reasoning: 3, cache: { read: 5, write: 2 } },
        path: { root: ROOT },
      }),
    );
    // Incomplete message with tokens but no timestamp yet -> must not poison cursor!
    db.prepare('INSERT INTO message VALUES (?, ?, ?)').run(
      'm2',
      'ses1',
      JSON.stringify({
        role: 'assistant',
        modelID: 'deepseek-r1',
        tokens: { input: 20, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
        path: { root: ROOT },
      }),
    );
  });

  const first = await parseCodeartsAgentIncremental({}, SINCE);
  assert.equal(first.result.eventsParsed, 1);
  assert.equal(first.result.buckets[0]?.source, 'codearts-agent');
  assert.equal(first.result.buckets[0]?.input_tokens, 30);
  assert.equal(first.result.buckets[0]?.output_tokens, 10);
  assert.equal(first.result.buckets[0]?.total_tokens, 50);

  // Now m2 gets its timestamp -> must still be parsed!
  writeDb(dbPath, (db) => {
    db.prepare('UPDATE message SET data = ? WHERE id = ?').run(
      JSON.stringify({
        role: 'assistant',
        modelID: 'deepseek-r1',
        time: { created: CREATED + 60_000, completed: CREATED + 60_000 },
        tokens: { input: 20, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
        path: { root: ROOT },
      }),
      'm2',
    );
  });
  const second = await parseCodeartsAgentIncremental(first.cursors, SINCE);
  assert.equal(second.result.eventsParsed, 1);
  assert.equal(second.result.buckets[0]?.total_tokens, 25);

  const dataDir = join(dir, 'data');
  const config: TudConfig = { deviceId: 'dev', hostname: 'host', dataDir, statsSince: SINCE };
  const synced = await syncAll(dataDir, config, 'codearts-agent');
  assert.equal(synced[0]?.eventsParsed, 2);
  const rows = await loadRecentBuckets(dataDir, SINCE);
  assert.equal(rows[0]?.total_tokens, 75);
});
