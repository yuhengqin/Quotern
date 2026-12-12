// 在独立进程内写入相同的合成半小时桶。候选库只保留最后一版，不提供生产读写入口。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { appendBuckets, loadBucketsForRange } from '../packages/core/dist/queue/index.js';
import { bucketKey } from '../packages/core/dist/queue/keys.js';

const options = { days: 365, 'per-day': 96, samples: 7 };
const args = process.argv.slice(2);
const engine = args[0] === '--engine' ? args.splice(0, 2)[1] : null;
for (let i = 0; i < args.length; i += 2) {
  const key = args[i].slice(2);
  const value = Number(args[i + 1]);
  if (!args[i].startsWith('--') || !Object.hasOwn(options, key) || !Number.isSafeInteger(value) || value < 1) {
    throw Error('Invalid benchmark argument ' + args[i]);
  }
  options[key] = value;
}
const { days, 'per-day': perDay, samples } = options;
if (days > 3650 || days * perDay > 2_000_000 || samples > 100) throw Error('Benchmark size out of range');
const clock = day => new Date(Date.UTC(2017, 0, 1 + day)).toISOString();
const since = clock(Math.max(0, days - 7));
function row(day, i, tokens) {
  return { hour_start: clock(day), source: 'codex', model: 'gpt-5', project: 'fixture-' + i,
    input_tokens: tokens - 10, output_tokens: 10, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0, total_tokens: tokens, conversation_count: 1 };
}

async function openStore(dir) {
  if (engine === 'jsonl') {
    return { write: rows => appendBuckets(dir, rows), read: start => loadBucketsForRange(dir, start), close() {} };
  }
  assert.equal(engine, 'sqlite');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(dir, 'usage.sqlite'));
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS buckets (id TEXT PRIMARY KEY, stamp TEXT, value TEXT); CREATE INDEX IF NOT EXISTS by_stamp ON buckets(stamp)');
  const put = db.prepare('INSERT OR REPLACE INTO buckets VALUES (?, ?, ?)');
  const query = db.prepare('SELECT value FROM buckets WHERE stamp >= ?');
  return {
    write(rows) {
      db.exec('BEGIN');
      try {
        for (const r of rows) put.run(bucketKey(r), r.hour_start, JSON.stringify(r));
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    read: start => Array.from(query.iterate(start), r => JSON.parse(r.value)),
    close: () => db.close(),
  };
}

async function diskBytes(dir) {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    total += entry.isDirectory() ? await diskBytes(path) : (await stat(path)).size;
  }
  return total;
}
const elapsed = start => Number((performance.now() - start).toFixed(2));
const p95 = values => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];

async function measure(dir) {
  let store = await openStore(dir);
  let revisions = 0;
  const start = performance.now();
  try {
    let batch = [];
    for (let day = 0; day < days; day++) {
      for (let i = 0; i < perDay; i++) {
        batch.push(row(day, i, 100));
        if (i % 4 === 0) batch.push(row(day, i, 125));
      }
      if (batch.length >= 8000 || day === days - 1) {
        revisions += batch.length;
        await store.write(batch);
        batch = [];
      }
    }
  } finally { store.close(); }
  const writeMs = elapsed(start);
  const bytes = await diskBytes(dir);
  const opened = performance.now();
  store = await openStore(dir);
  try {
    const all = await store.read(clock(0));
    const readMs = elapsed(opened);
    assert.equal(all.length, days * perDay);
    const hash = createHash('sha256');
    for (const r of all.sort((a, b) => a.hour_start.localeCompare(b.hour_start) || a.project.localeCompare(b.project))) {
      hash.update(JSON.stringify(r));
    }
    const rows = all.length;
    all.length = 0;
    const readTimes = [], writeTimes = [];
    let weekRows, lastTokens;
    for (let i = 1; i <= samples; i++) {
      const update = performance.now();
      await store.write([row(days - 1, 0, 100 + i)]);
      writeTimes.push(elapsed(update));
      const scan = performance.now();
      const week = await store.read(since);
      readTimes.push(elapsed(scan));
      weekRows = week.length;
      lastTokens = week.find(r => r.project === 'fixture-0' && r.hour_start === clock(days - 1))?.total_tokens;
      assert.equal(weekRows, Math.min(days, 7) * perDay);
      assert.equal(lastTokens, 100 + i);
    }
    return { engine, rows, revisions, samples, bytes, writeMs, readMs, weekRows, lastTokens,
      weekP95Ms: p95(readTimes), incrementP95Ms: p95(writeTimes), peakRssKiB: process.resourceUsage().maxRSS, digest: hash.digest('hex') };
  } finally { store.close(); }
}

if (engine) {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-store-'));
  try { console.log(JSON.stringify(await measure(dir))); }
  finally { await rm(dir, { recursive: true, force: true }); }
} else {
  const stores = [];
  for (const kind of ['jsonl', 'sqlite']) {
    const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), '--engine', kind, ...args]);
    stores.push(JSON.parse(stdout));
  }
  assert.equal(stores[0].digest, stores[1].digest, '合成数据的完整回读结果不同');
  console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, ...options, stores }, null, 2));
}
