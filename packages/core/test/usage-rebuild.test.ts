import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rebuildUsageHistory } from '../src/usage-rebuild.js';
import { loadConfig } from '../src/config.js';
import { readUsageReport } from '../src/usage-report.js';
import { readUsageTrace } from '../src/usage-history.js';
import { encodeUsageBatch, NEXT_CURSORS, PENDING_BATCH } from '../src/queue/storage.js';

const now = new Date('2026-10-20T08:00:00Z');
const row = { source: 'codex', project: 'fixture', hour_start: '2026-10-15T16:00:00.000Z', model: 'local-model', input_tokens: 10, output_tokens: 2,
  reasoning_output_tokens: 5, cached_input_tokens: 0, cache_creation_input_tokens: 0, total_tokens: 12, conversation_count: 1 };
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'quotern-rebuild-test-')), dir = join(root, 'input'), out = join(root, 'new');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(dir, 'queue'), { recursive: true });
  await writeFile(join(dir, 'config.json'), JSON.stringify({ statsSince: '2026-10-01T00:00:00Z', token: 'secret' }));
  await writeFile(join(dir, 'pricing-overlay.json'), JSON.stringify({ exact: { 'local-model': { input: 2, output: 5 } } }));
  await writeFile(join(dir, 'cursors.json'), '{}');
  const path = join(dir, 'queue/2026-10.jsonl');
  await writeFile(path, JSON.stringify(row) + '\n' + JSON.stringify({ ...row, input_tokens: 20, total_tokens: 27 }));
  return { root, dir, path, out };
}
async function snapshot(dir: string) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return Promise.all(entries.map(async f => [f.name, f.isFile() ? await readFile(join(f.parentPath, f.name), 'utf8') : 'dir']));
}

test('rebuild preserves all absolute revisions, recomputes totals and the manifest, verifies pricing, and leaves source intact', async t => {
  const { dir, out } = await fixture(t);
  await writeFile(join(dir, 'queue/manifest.json'), 'corrupt');
  await writeFile(join(dir, 'session-token.txt'), 'secret');
  const notes = JSON.stringify({ version: 1, revision: 3, monthlyUsd: { ['codex:' + 'a'.repeat(64)]: 20 }, tasks: [] });
  await writeFile(join(dir, 'analysis-notes.json'), notes);
  const before = await snapshot(dir);
  const result = await rebuildUsageHistory(dir, out, { now });
  assert.equal(result.correctedTotals, 1);
  assert.equal(result.rows, 2);
  assert.equal(result.summary.tokens, 27);
  assert.deepEqual(await snapshot(dir), before);
  const copy = await snapshot(out);
  assert.equal(await readFile(join(out, 'analysis-notes.json'), 'utf8'), notes);
  assert.doesNotMatch(JSON.stringify(copy), /secret|session-token|incomplete|corrupt/);
  assert.deepEqual(JSON.parse(await readFile(join(out, 'queue/manifest.json'), 'utf8')).files.map((f: { month: string }) => f.month), ['2026-10']);
  const trace = await readUsageTrace(out, { days: 30 }, { now });
  assert.deepEqual(trace.records[0]!.revisions.map(r => r.tokens), [17, 27]);
  assert.equal(trace.issues.count, 0);
  assert.deepEqual(trace.summary, (await readUsageReport(dir, { days: 30 }, { now })).summary);
  await assert.rejects(rebuildUsageHistory(dir, out), /TARGET_EXISTS/);
  assert.deepEqual(await snapshot(out), copy);
});

test('rebuild replays only a verified pending batch into the copy', async t => {
  const { dir, out } = await fixture(t);
  const cursors = '{"codex":{"files":{}}}';
  await writeFile(join(dir, NEXT_CURSORS), cursors);
  await writeFile(join(dir, PENDING_BATCH), encodeUsageBatch([{ ...row, input_tokens: 40, total_tokens: 47 }], cursors));
  const before = await snapshot(dir);
  const result = await rebuildUsageHistory(dir, out, { now });
  assert.equal(result.summary.tokens, 47);
  assert.equal(result.pendingRows, 1);
  assert.deepEqual(await snapshot(dir), before);
  assert.equal(await readFile(join(out, 'cursors.json'), 'utf8'), cursors);
  assert.ok(!(await readdir(out)).includes(PENDING_BATCH));
});

test('unverifiable inputs never publish a partial history or overwrite an existing target', async t => {
  const { dir, root, path, out } = await fixture(t);
  await assert.rejects(rebuildUsageHistory(dir, join(dir, 'copy')), /TARGET_INSIDE/);
  await writeFile(path, JSON.stringify(row) + '\n{incomplete\n');
  const before = await snapshot(dir);
  await assert.rejects(rebuildUsageHistory(dir, out), /INVALID_ROW.*2026-10.*2/);
  assert.deepEqual(await snapshot(dir), before);
  assert.deepEqual(await readdir(root), ['input']);
  await writeFile(path, JSON.stringify(row));
  await writeFile(join(dir, NEXT_CURSORS), '{"other":{}}');
  await writeFile(join(dir, PENDING_BATCH), encodeUsageBatch([row], '{}'));
  await assert.rejects(rebuildUsageHistory(dir, out), /pending usage cursors/);
  assert.deepEqual(await readdir(root), ['input']);
});

test('rebuild refuses linked inputs', { skip: process.platform === 'win32' }, async t => {
  const { dir, root, path, out } = await fixture(t);
  await symlink(path, join(dir, 'queue/2026-11.jsonl'));
  await assert.rejects(rebuildUsageHistory(dir, out), /LINK/);
  assert.deepEqual(await readdir(root), ['input']);
});

test('a partial publish after disk exhaustion is blocked for both readers and the next app start', async t => {
  const { dir, out } = await fixture(t);
  const { default: io } = await import('node:fs/promises');
  const { syncBuiltinESMExports } = await import('node:module');
  const before = await snapshot(dir);
  const copy = io.copyFile;
  const mock = t.mock.method(io, 'copyFile', async (...args: Parameters<typeof copy>) => {
    if (String(args[1]).endsWith('.jsonl')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return copy(...args);
  });
  syncBuiltinESMExports();
  try { await assert.rejects(rebuildUsageHistory(dir, out, { now }), { code: 'ENOSPC' }); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(await snapshot(dir), before);
  assert.ok((await readdir(out)).includes('.backup-restore-incomplete'));
  await assert.rejects(readUsageReport(out, {}, { now }), /BACKUP_INCOMPLETE/);
  await assert.rejects(readUsageTrace(out, {}, { now }), /BACKUP_INCOMPLETE/);
});

test('rebuild rejects a source change during publication and keeps the stale copy unavailable', async t => {
  const { root, dir, path, out } = await fixture(t);
  const first = { ...row, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 10 };
  const second = { ...first, project: 'another' };
  await writeFile(path, JSON.stringify(first) + '\n');
  const { default: io } = await import('node:fs/promises');
  const { syncBuiltinESMExports } = await import('node:module');
  const copy = io.copyFile;
  let changed = false;
  const mock = t.mock.method(io, 'copyFile', async (...args: Parameters<typeof copy>) => {
    await copy(...args);
    if (changed) return;
    changed = true;
    await appendFile(path, JSON.stringify(second) + '\n');
  });
  syncBuiltinESMExports();
  try { await assert.rejects(rebuildUsageHistory(dir, out, { now }), /USAGE_REBUILD_SOURCE_CHANGED/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(changed);
  assert.equal(await readFile(path, 'utf8'), JSON.stringify(first) + '\n' + JSON.stringify(second) + '\n');
  assert.equal((await readUsageTrace(dir, { all: true }, { now })).summary.tokens, 20);
  assert.ok((await readdir(out)).includes('.backup-restore-incomplete'));
  await assert.rejects(readUsageReport(out, {}, { now }), /BACKUP_INCOMPLETE/);
  await assert.rejects(readUsageTrace(out, {}, { now }), /BACKUP_INCOMPLETE/);
  await assert.rejects(loadConfig(out), /BACKUP_INCOMPLETE/);
  const retry = await rebuildUsageHistory(dir, join(root, 'retry'), { now });
  assert.equal(retry.summary.tokens, 20);
});

test('rebuild refuses invalid UTF-8 even if replacing bad bytes would produce parseable JSON', async t => {
  const { dir, root, path, out } = await fixture(t);
  const bytes = Buffer.from(JSON.stringify(row));
  bytes[bytes.indexOf('fixture')] = 255;
  await writeFile(path, bytes);
  await assert.rejects(rebuildUsageHistory(dir, out), /INVALID_ROW|encoded data/);
  assert.deepEqual(await readdir(root), ['input']);
});
