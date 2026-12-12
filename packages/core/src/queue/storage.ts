import { createReadStream, existsSync } from 'node:fs';
import { open, readdir, readFile, appendFile, mkdir, unlink, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { renameReplacing, writeFileAtomicReplacing, type AtomicWriteIo } from '../atomic-file.js';

import type { CursorsFile, ManifestFile, QueueBucket } from '../types.js';
import { bucketKey, monthFromHourStart } from './keys.js';
import { manifestPath, queueDir } from '../paths.js';

export const PENDING_BATCH = '.pending-usage.json';
// Publish the marker only after staging complete cursors. Absolute replacement
// rows make replay idempotent, even if the last append ended mid-line.
export const NEXT_CURSORS = '.next-cursors.json';

export async function visitJsonlFile(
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

export async function listQueueMonths(dataDir: string): Promise<string[]> {
  const dir = queueDir(dataDir);
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir);
  return entries
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => f.replace('.jsonl', ''))
    .sort();
}

// Only a pending append authorizes tail repair. Never discard a complete
// final record without a newline or skip corruption in earlier records.
async function repairAppendTail(file: string): Promise<void> {
  const handle = await open(file, 'r+').catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (!handle) return;
  try {
    const { size } = await handle.stat();
    let end = size;
    const parts: Buffer[] = [];
    while (end > 0) {
      const start = Math.max(0, end - 65536);
      const part = Buffer.alloc(end - start);
      const { bytesRead } = await handle.read(part, 0, part.length, start);
      if (bytesRead !== part.length) throw new Error('Queue changed during recovery');
      const newline = part.lastIndexOf(10);
      parts.push(part.subarray(newline + 1));
      end = start + newline + 1;
      if (newline >= 0) break;
    }
    if (end === size) return;
    const tail = Buffer.concat(parts.reverse()).toString('utf8');
    try {
      JSON.parse(tail);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      await handle.truncate(end);
      return;
    }
    await handle.write('\n', size);
  } finally { await handle.close(); }
}

export async function appendBucketsUnlocked(dataDir: string, buckets: QueueBucket[], recover = false): Promise<void> {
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
    if (recover) await repairAppendTail(file);
    await appendFile(file, lines, 'utf8');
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

export async function readPendingRows(marker: string): Promise<QueueBucket[]> {
  const batch = JSON.parse(await readFile(marker, 'utf8'));
  if (batch.version !== 1 || !Array.isArray(batch.rows)) throw new Error('Invalid pending usage batch');
  return batch.rows;
}

/** Called under the data lock before another collection, clear or backup. */
export async function recoverUsageBatch(dir: string): Promise<void> {
  const marker = join(dir, PENDING_BATCH);
  const staged = join(dir, NEXT_CURSORS);
  resetCursorsCache(dir);
  if (existsSync(staged)) {
    await appendBucketsUnlocked(dir, await readPendingRows(marker), true);
    await renameReplacing(staged, join(dir, 'cursors.json'));
  }
  // An absent staged file means the rename completed before interruption.
  await unlink(marker);
}

export async function cursorStamp(file: string): Promise<string> {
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
  value: CursorsFile;
  serialized: string;
}

export const cursorsCache = new Map<string, CursorsCacheEntry>();

/** Test seam: drop the in-memory cursors cache (does not touch disk). */
export function resetCursorsCache(dataDir?: string): void {
  if (dataDir) cursorsCache.delete(dataDir);
  else cursorsCache.clear();
}

export async function writeFileAtomic(
  filePath: string,
  data: string,
  io?: AtomicWriteIo,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFileAtomicReplacing(filePath, data, { io });
}
