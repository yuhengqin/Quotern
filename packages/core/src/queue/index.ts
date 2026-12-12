import { createReadStream, existsSync } from 'node:fs';
import { readdir, readFile, appendFile, mkdir, unlink, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { renameReplacing, writeFileAtomicReplacing, type AtomicWriteIo } from '../atomic-file.js';
import { PENDING_BATCH, withDataTransaction } from '../data-transaction.js';
import { matchesCursorJson } from './cursor-json.js';

import type { CursorsFile, ManifestFile, QueueBucket } from '../types.js';
import { bucketKey, monthFromHourStart } from './keys.js';
import { manifestPath, queueDir } from '../paths.js';
import { activeRecoveryRows, mergeRecoveryRows, readRecoveryRows, RECOVERY_FILE, recoveryFloor } from '../usage-recovery.js';

async function visitJsonlFile(
  filePath: string,
  visitor: (row: QueueBucket) => void,
): Promise<void> {
  if (!existsSync(filePath)) return;
  const input = createReadStream(filePath, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    try {
      visitor(JSON.parse(line) as QueueBucket);
    } catch {
      // skip bad lines
    }
  }
}

export async function readJsonlFile(filePath: string): Promise<QueueBucket[]> {
  const rows: QueueBucket[] = [];
  await visitJsonlFile(filePath, (row) => rows.push(row));
  return rows;
}

export function dedupeBuckets(rows: QueueBucket[]): QueueBucket[] {
  const seen = new Map<string, QueueBucket>();
  for (const row of rows) {
    seen.set(bucketKey(row), row);
  }
  return Array.from(seen.values());
}

export function filterSince(rows: QueueBucket[], statsSince: string): QueueBucket[] {
  const since = new Date(statsSince).getTime();
  return rows.filter((r) => new Date(r.hour_start).getTime() >= since);
}

export async function listQueueMonths(dataDir: string): Promise<string[]> {
  const dir = queueDir(dataDir);
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir);
  return entries
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => f.replace('.jsonl', ''))
    .sort();
}

export async function loadBucketsForRange(
  dataDir: string,
  statsSince: string,
  months?: string[],
): Promise<QueueBucket[]> {
  await finishPendingBatch(dataDir);
  const monthList = months ?? (await listQueueMonths(dataDir));
  const since = new Date(statsSince).getTime();
  const seen = new Map<string, QueueBucket>();
  for (const month of monthList) {
    await visitJsonlFile(
      join(queueDir(dataDir), `${month}.jsonl`),
      (row) => {
        if (new Date(row.hour_start).getTime() < since) return;
        seen.set(bucketKey(row), row);
      },
    );
  }
  return Array.from(seen.values());
}

export async function loadRecentBuckets(
  dataDir: string,
  statsSince: string,
): Promise<QueueBucket[]> {
  // Load every month from the collect floor through now (today/7D/30D/90D).
  return loadBucketsForRange(dataDir, statsSince);
}

/** Reports see imported requests without folding them into the collector's raw queue. */
export async function loadUsageSnapshot(dataDir: string, statsSince: string): Promise<{ rows: QueueBucket[]; since: string }> {
  const recovered = await readRecoveryRows(dataDir);
  if (!recovered.length) return { rows: await loadBucketsForRange(dataDir, statsSince), since: statsSince };
  const base = await loadBucketsForRange(dataDir, '0001-01-01T00:00:00.000Z');
  const since = recoveryFloor(statsSince, recovered);
  return { rows: filterSince(mergeRecoveryRows(base, activeRecoveryRows(base, recovered)), since), since };
}

export async function clearQueueBuckets(dataDir: string): Promise<void> {
  return withDataTransaction(dataDir, () => clearQueueBucketsUnlocked(dataDir));
}
async function clearQueueBucketsUnlocked(dataDir: string): Promise<void> {
  const dir = queueDir(dataDir);
  if (!existsSync(dir)) return;
  const entries = await readdir(dir);
  for (const name of entries) {
    if (!name.endsWith('.jsonl')) continue;
    await unlink(join(dir, name)).catch(() => undefined);
  }
  await rebuildManifest(dataDir);
}

export async function clearCursors(dataDir: string): Promise<void> {
  return withDataTransaction(dataDir, () => clearCursorsUnlocked(dataDir));
}
async function clearCursorsUnlocked(dataDir: string): Promise<void> {
  await writeFileAtomic(join(dataDir, 'cursors.json'), '{}\n');
  resetCursorsCache(dataDir);
}

/** Reset incremental cursors + local queue so the next sync can re-collect. */
export async function resetLocalUsageCache(dataDir: string): Promise<void> {
  await withDataTransaction(dataDir, async () => {
    await clearCursors(dataDir); await clearQueueBuckets(dataDir);
    await unlink(join(dataDir, RECOVERY_FILE)).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
  });
}

export async function appendBuckets(
  dataDir: string,
  buckets: QueueBucket[],
): Promise<void> {
  return withDataTransaction(dataDir, () => appendBucketsUnlocked(dataDir, buckets));
}
async function appendBucketsUnlocked(dataDir: string, buckets: QueueBucket[], recover = false): Promise<void> {
  if (buckets.length === 0) return;
  const byMonth = new Map<string, QueueBucket[]>();
  for (const b of buckets) {
    const month = monthFromHourStart(b.hour_start);
    if (!byMonth.has(month)) byMonth.set(month, []);
    byMonth.get(month)!.push(b);
  }
  for (const [month, rows] of byMonth) {
    const file = join(queueDir(dataDir), `${month}.jsonl`);
    await mkdir(queueDir(dataDir), { recursive: true });
    const lines = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
    await appendFile(file, recover ? '\n' + lines : lines, 'utf8');
  }
  await updateManifest(dataDir, Array.from(byMonth.keys()), byMonth);
}

/** Full rebuild — used after clear or when manifest is missing/corrupt. */
export async function rebuildManifest(dataDir: string): Promise<void> {
  const months = await listQueueMonths(dataDir);
  const files = [];
  for (const month of months) {
    const path = `queue/${month}.jsonl`;
    const rows = await readJsonlFile(join(dataDir, path));
    const deduped = dedupeBuckets(rows);
    let firstHour: string | null = null;
    let lastHour: string | null = null;
    for (const r of deduped) {
      if (!firstHour || r.hour_start < firstHour) firstHour = r.hour_start;
      if (!lastHour || r.hour_start > lastHour) lastHour = r.hour_start;
    }
    files.push({ month, path, firstHour, lastHour });
  }
  const activeMonth = months.at(-1) ?? monthFromHourStart(new Date().toISOString());
  const manifest: ManifestFile = { activeMonth, files };
  await writeFileAtomic(manifestPath(dataDir), `${JSON.stringify(manifest, null, 2)}\n`);
}

/**
 * Incremental manifest update: only touch months that received appends.
 * Avoids re-reading every historical jsonl on each small write.
 */
async function updateManifest(
  dataDir: string,
  touchedMonths?: string[],
  appendedByMonth?: Map<string, QueueBucket[]>,
): Promise<void> {
  if (!touchedMonths || touchedMonths.length === 0) {
    await rebuildManifest(dataDir);
    return;
  }

  let existing: ManifestFile | null = null;
  const path = manifestPath(dataDir);
  if (existsSync(path)) {
    try {
      existing = JSON.parse(await readFile(path, 'utf8')) as ManifestFile;
    } catch {
      existing = null;
    }
  }
  if (!existing?.files) {
    await rebuildManifest(dataDir);
    return;
  }

  const byMonth = new Map(existing.files.map((f) => [f.month, { ...f }]));
  for (const month of touchedMonths) {
    const prev = byMonth.get(month) ?? {
      month,
      path: `queue/${month}.jsonl`,
      firstHour: null as string | null,
      lastHour: null as string | null,
    };
    const appended = appendedByMonth?.get(month) ?? [];
    for (const row of appended) {
      if (!prev.firstHour || row.hour_start < prev.firstHour) {
        prev.firstHour = row.hour_start;
      }
      if (!prev.lastHour || row.hour_start > prev.lastHour) {
        prev.lastHour = row.hour_start;
      }
    }
    // If month file exists but we have no prior bounds, sample from append only
    // (already done). Do not re-read the full jsonl.
    byMonth.set(month, prev);
  }

  const files = Array.from(byMonth.values()).sort((a, b) =>
    a.month.localeCompare(b.month),
  );
  const months = files.map((f) => f.month);
  const activeMonth =
    months.at(-1) ?? monthFromHourStart(new Date().toISOString());
  const manifest: ManifestFile = { activeMonth, files };
  await writeFileAtomic(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

// Publish the marker only after staging complete cursors. Absolute replacement
// rows make replay idempotent, even if the last append ended mid-line.
const NEXT_CURSORS = '.next-cursors.json';

async function finishPendingBatch(dir: string): Promise<void> {
  if (existsSync(join(dir, PENDING_BATCH))) await withDataTransaction(dir, async () => {});
}

/** Called under the data lock before another collection, clear or backup. */
export async function recoverUsageBatch(dir: string): Promise<void> {
  const marker = join(dir, PENDING_BATCH);
  const staged = join(dir, NEXT_CURSORS);
  resetCursorsCache(dir);
  if (existsSync(staged)) {
    const batch = JSON.parse(await readFile(marker, 'utf8'));
    if (batch.version !== 1 || !Array.isArray(batch.rows)) throw new Error('Invalid pending usage batch');
    await appendBucketsUnlocked(dir, batch.rows, true);
    await renameReplacing(staged, join(dir, 'cursors.json'));
  }
  // An absent staged file means the rename completed before interruption.
  await unlink(marker);
}

export async function commitUsageBatch(dir: string, rows: QueueBucket[], cursors: CursorsFile): Promise<void> {
  await withDataTransaction(dir, async () => {
    const marker = join(dir, PENDING_BATCH);
    const staged = join(dir, NEXT_CURSORS);
    const file = join(dir, 'cursors.json');
    const serialized = JSON.stringify(cursors);
    await writeFileAtomic(staged, serialized + '\n');
    await writeFileAtomic(marker, JSON.stringify({ version: 1, rows }));
    await appendBucketsUnlocked(dir, rows);
    await renameReplacing(staged, file);
    await unlink(marker);
    cursorsCache.set(dir, { value: cursors, serialized, stamp: await cursorStamp(file) });
  });
}

async function cursorStamp(file: string): Promise<string> {
  try {
    const s = await stat(file, { bigint: true });
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

interface CursorsCacheEntry {
  stamp: string;
  value: import('../types.js').CursorsFile;
  serialized: string;
}

const cursorsCache = new Map<string, CursorsCacheEntry>();

/** Test seam: drop the in-memory cursors cache (does not touch disk). */
export function resetCursorsCache(dataDir?: string): void {
  if (dataDir) cursorsCache.delete(dataDir);
  else cursorsCache.clear();
}

export async function loadCursors(dataDir: string): Promise<CursorsFile> {
  await finishPendingBatch(dataDir);
  const file = join(dataDir, 'cursors.json');
  const stamp = await cursorStamp(file);
  const hit = cursorsCache.get(dataDir);
  if (hit?.stamp === stamp) return hit.value;
  const serialized = stamp ? (await readFile(file, 'utf8')).trim() : '{}';
  const value = JSON.parse(serialized) as CursorsFile;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid cursors.json');
  cursorsCache.set(dataDir, { value, serialized, stamp });
  return value;
}

export async function saveCursors(dataDir: string, cursors: import('../types.js').CursorsFile): Promise<void> {
  return withDataTransaction(dataDir, () => saveCursorsUnlocked(dataDir, cursors));
}
export async function writeFileAtomic(
  filePath: string,
  data: string,
  io?: AtomicWriteIo,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFileAtomicReplacing(filePath, data, { io });
}

async function saveCursorsUnlocked(dataDir: string, cursors: import('../types.js').CursorsFile): Promise<void> {
  const hit = cursorsCache.get(dataDir);
  if (hit && hit.stamp === await cursorStamp(join(dataDir, 'cursors.json')) && matchesCursorJson(cursors, hit.serialized)) {
    hit.value = cursors;
    return;
  }
  // Compact form: this file is rewritten after every sync and can be large
  // (dedup hashes); pretty-printing roughly doubles the serialize/write cost.
  const json = JSON.stringify(cursors);
  await writeFileAtomic(join(dataDir, 'cursors.json'), `${json}\n`);
  cursorsCache.set(dataDir, { value: cursors, serialized: json, stamp: await cursorStamp(join(dataDir, 'cursors.json')) });
}

/** True when a sync round changed parser cursors and they must be persisted. */
export function syncMutatedCursors(
  results: Array<{ skipped?: boolean; filesProcessed: number; bucketsWritten: number }>,
): boolean {
  return results.some(
    (r) => !r.skipped && (r.filesProcessed > 0 || r.bucketsWritten > 0),
  );
}
