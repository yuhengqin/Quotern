import { createHash, type Hash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { BACKUP_INCOMPLETE_FILE } from './backup.js';
import { safeConfig, validateBackupCursors, validateBackupSessions } from './backup-validation.js';
import { withDataTransaction } from './data-transaction.js';
import { computeTokens, validateManualPricing, validatePricingData } from './pricing/index.js';
import { monthFromHourStart } from './queue/keys.js';
import { appendBucketsUnlocked, NEXT_CURSORS, pendingCursorStaged, PENDING_BATCH, readPendingBatch, rebuildManifest } from './queue/storage.js';
import { validStoredBucket } from './queue/validation.js';
import type { QueueBucket } from './types.js';
import { readUsageAudit } from './usage-history.js';
import { ANALYSIS_FILE, MAX_NOTES_BYTES, validAnalysisNotes } from './analysis-notes.js';
import { RECOVERY_FILE, validateRecoveryDocument } from './usage-recovery.js';

const optional = async (path: string) => {
  try { return await lstat(path, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return null; }
};

async function inputs(dir: string) {
  if (await optional(join(dir, BACKUP_INCOMPLETE_FILE))) throw new Error('BACKUP_INCOMPLETE');
  const files = ['config.json', 'cursors.json', 'pricing-manual.json', 'pricing-overlay.json', ANALYSIS_FILE, RECOVERY_FILE, PENDING_BATCH, NEXT_CURSORS];
  for (const name of ['queue', 'sessions']) {
    const path = join(dir, name), info = await optional(path);
    if (!info) continue;
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('USAGE_REBUILD_LINK');
    for (const file of (await readdir(path)).sort()) {
      if (name === 'queue' ? file.endsWith('.jsonl') : /^[a-z][a-z0-9-]{0,63}\.json$/.test(file)) files.push(name + '/' + file);
    }
  }
  const versions = new Map<string, string>();
  for (const path of files) {
    const info = await optional(join(dir, path));
    if (!info) continue;
    if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1n) throw new Error('USAGE_REBUILD_LINK');
    versions.set(path, [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(':'));
  }
  if (!versions.has('config.json')) throw new Error('USAGE_REBUILD_MISSING_CONFIG');
  return versions;
}

function checkedMetadata(name: string, content: string) {
  try {
    const value = JSON.parse(content);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid document');
    if (name === 'config.json') return JSON.stringify(safeConfig(value)) + '\n';
    if (name === 'cursors.json') validateBackupCursors(value);
    else if (name === ANALYSIS_FILE) {
      if (Buffer.byteLength(content) > MAX_NOTES_BYTES || !validAnalysisNotes(value)) throw new Error('Invalid analysis notes');
    }
    else if (name === 'pricing-manual.json') validateManualPricing(value);
    else if (name === 'pricing-overlay.json') {
      const parsed = validatePricingData(value);
      if (!parsed.ok) throw new Error('Invalid overlay');
      return JSON.stringify(parsed.data) + '\n';
    } else if (name === RECOVERY_FILE) validateRecoveryDocument(value);
    else if (name.startsWith('sessions/')) validateBackupSessions(value, name.slice(9, -5));
    else throw new Error('Unexpected file');
    return content;
  } catch (cause) { throw new Error('USAGE_REBUILD_INVALID_METADATA ' + name, { cause }); }
}

async function digest(file: string) {
  const sha = createHash('sha256');
  for await (const chunk of createReadStream(file)) sha.update(chunk);
  return sha.digest('hex');
}

async function* strictUtf8(file: string) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const chunk of createReadStream(file)) yield decoder.decode(chunk, { stream: true });
  yield decoder.decode();
}

async function stageHistory(dir: string, stage: string, versions: Map<string, string>) {
  const batch = versions.has(PENDING_BATCH) ? await readPendingBatch(join(dir, PENDING_BATCH)) : null;
  const staged = batch && await pendingCursorStaged(dir, batch);
  const expected = new Map<string, string>(), months = new Map<string, Hash>();
  for (const path of versions.keys()) {
    if (path === PENDING_BATCH || path.startsWith('queue/') || (staged ? path === 'cursors.json' : path === NEXT_CURSORS)) continue;
    const name = path === NEXT_CURSORS ? 'cursors.json' : path;
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(join(dir, path)));
    const content = checkedMetadata(name, raw);
    await mkdir(dirname(join(stage, name)), { recursive: true, mode: 0o700 });
    await writeFile(join(stage, name), content, { flag: 'wx', mode: 0o600 });
    expected.set(name, createHash('sha256').update(content).digest('hex'));
  }
  let rows = 0, correctedTotals = 0, movedRows = 0;
  const buffer: QueueBucket[] = [];
  const add = (row: QueueBucket, path: string) => {
    const month = monthFromHourStart(row.hour_start);
    if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('USAGE_REBUILD_INVALID_DATE');
    const name = 'queue/' + month + '.jsonl';
    if (path !== PENDING_BATCH && path !== name) movedRows++;
    const total = computeTokens(row);
    if (row.total_tokens !== total) { row.total_tokens = total; correctedTotals++; }
    const sha = months.get(name) ?? createHash('sha256');
    sha.update(JSON.stringify(row) + '\n');
    months.set(name, sha);
    buffer.push(row); rows++;
  };
  const flush = async () => { await appendBucketsUnlocked(stage, buffer); buffer.length = 0; };
  for (const path of versions.keys()) {
    if (!path.startsWith('queue/')) continue;
    const input = Readable.from(strictUtf8(join(dir, path)));
    const lines = createInterface({ input, crlfDelay: Infinity });
    let line = 0;
    try {
      for await (const text of lines) {
        line++;
        if (!text.trim()) continue;
        let row: QueueBucket;
        try {
          row = JSON.parse(text);
          if (!validStoredBucket(row)) throw new Error('Invalid bucket');
        } catch (cause) { throw new Error('USAGE_REBUILD_INVALID_ROW ' + path + ' ' + line, { cause }); }
        add(row, path);
        if (buffer.length >= 4096) await flush();
      }
    } finally { input.destroy(); }
  }
  for (const row of batch?.rows ?? []) {
    add(row, PENDING_BATCH);
    if (buffer.length >= 4096) await flush();
  }
  await flush();
  await mkdir(join(stage, 'queue'), { recursive: true, mode: 0o700 });
  await rebuildManifest(stage);
  for (const [name, sha] of months) expected.set(name, sha.digest('hex'));
  expected.set('queue/manifest.json', await digest(join(stage, 'queue/manifest.json')));
  return { expected, rows, correctedTotals, movedRows, pendingRows: batch?.rows.length ?? 0 };
}

/** Build an independent usage history. No source transactions, ownership changes or in-place repairs. */
export async function rebuildUsageHistory(dataDir: string, requestedTarget: string, options: { now?: Date } = {}) {
  if (!isAbsolute(requestedTarget)) throw new Error('USAGE_REBUILD_TARGET_ABSOLUTE');
  const dir = await realpath(dataDir);
  const parent = await realpath(dirname(resolve(requestedTarget)));
  const target = join(parent, basename(resolve(requestedTarget)));
  const rel = relative(dir, target);
  if (!rel || !(rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel))) throw new Error('USAGE_REBUILD_TARGET_INSIDE');
  if (await optional(target)) throw new Error('USAGE_REBUILD_TARGET_EXISTS');
  const versions = await inputs(dir);
  const verifySource = async () => {
    if (!isDeepStrictEqual(versions, await inputs(dir))) throw new Error('USAGE_REBUILD_SOURCE_CHANGED');
  };
  const stage = await mkdtemp(join(parent, '.quotern-rebuild-'));
  try {
    const { expected, ...result } = await stageHistory(dir, stage, versions);
    const now = options.now ?? new Date();
    const audit = await readUsageAudit(stage, { all: true }, { now });
    if (!audit.complete) throw new Error('USAGE_REBUILD_SOURCE_CHANGED');
    await verifySource();
    // Reserve the target exclusively. A failed copy stays marked incomplete, never available for collection.
    await mkdir(target, { mode: 0o700 });
    await withDataTransaction(target, async () => {
      const marker = join(target, BACKUP_INCOMPLETE_FILE);
      await writeFile(marker, 'Usage rebuild is incomplete.\n', { flag: 'wx', mode: 0o600 });
      for (const [name, sha] of expected) {
        const path = join(target, name);
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await copyFile(join(stage, name), path, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        if (await digest(path) !== sha) throw new Error('USAGE_REBUILD_HASH_MISMATCH');
      }
      // The source can advance while the staged files are copied and verified.
      await verifySource();
      await unlink(marker);
    });
    return { schemaVersion: 1 as const, target, ...result, files: expected.size, summary: audit.summary, issues: audit.issues };
  } finally { await rm(stage, { recursive: true, force: true }); }
}
