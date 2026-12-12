import { existsSync } from 'node:fs';
import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { renameReplacing } from '../atomic-file.js';
import { withDataTransaction } from '../data-transaction.js';
import { validStoredBucket } from './validation.js';
import { matchesCursorJson } from './cursor-json.js';
import type { CursorsFile, QueueBucket } from '../types.js';
import { bucketKey, monthFromHourStart } from './keys.js';
import { queueDir } from '../paths.js';
import {
  appendBucketsUnlocked, cursorsCache, cursorStamp, listQueueMonths, NEXT_CURSORS, PENDING_BATCH,
  encodeUsageBatch, readPendingBatch, rebuildManifest, resetCursorsCache, visitJsonlFile, writeFileAtomic,
} from './storage.js';
import { activeRecoveryRows, mergeRecoveryRows, readRecoveryRows, RECOVERY_FILE, recoveryFloor } from '../usage-recovery.js';

export { dedupeBuckets, listQueueMonths, readJsonlFile, rebuildManifest, resetCursorsCache, writeFileAtomic } from './storage.js';

export function filterSince(rows: QueueBucket[], statsSince: string): QueueBucket[] {
  const since = new Date(statsSince).getTime();
  return rows.filter((r) => new Date(r.hour_start).getTime() >= since);
}

export async function loadBucketsForRange(
  dataDir: string,
  statsSince: string,
  months?: string[],
): Promise<QueueBucket[]> {
  // Readers must not take a writer lock or install cursors. A published
  // batch contains absolute values, even when some appends already landed.
  const marker = join(dataDir, PENDING_BATCH);
  const cursors = join(dataDir, 'cursors.json');
  const since = Date.parse(statsSince);
  const firstMonth = monthFromHourStart(statsSince);
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await cursorStamp(cursors);
    const batch = await cursorStamp(marker);
    const seen = new Map<string, QueueBucket>();
    const take = (row: QueueBucket) => {
      if (Date.parse(row.hour_start) >= since) seen.set(bucketKey(row), row);
    };
    for (const month of months ?? await listQueueMonths(dataDir)) {
      // 按写入端的 UTC 分区裁剪。兼容旧文件名，不依赖可能过期的 manifest。
      if (/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month) && month < firstMonth) continue;
      await visitJsonlFile(join(queueDir(dataDir), month + '.jsonl'), take);
    }
    if (batch) {
      let pending: QueueBucket[];
      try { pending = (await readPendingBatch(marker)).rows; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      for (const row of pending) {
        if (!months || months.includes(monthFromHourStart(row.hour_start))) take(row);
      }
    }
    if (batch === await cursorStamp(marker) && before === await cursorStamp(cursors)) return Array.from(seen.values());
  }
  throw new Error('USAGE_SNAPSHOT_CHANGED');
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
  // A wider scan replaces precise rows, but must still be able to retract
  // the old ledger's provisional rows, including those in another month.
  const { codex } = await loadCursors(dataDir);
  const gaps = codex?.ledgerGaps;
  const next: CursorsFile = {};
  if (codex && gaps && Object.keys(gaps).length) {
    const ids = new Set(Object.values(gaps).flat().map(item => item.threadId));
    next.codex = {
      files: {}, ledgerRescan: true, ledgerGaps: gaps,
      ledgerTotals: Object.fromEntries(Object.entries(codex.ledgerTotals ?? {}).filter(([id]) => ids.has(id))),
      ledgerReadings: Object.fromEntries(Object.entries(codex.ledgerReadings ?? {}).filter(([id]) => ids.has(id))),
    };
  }
  // The queued runner checks again after any earlier scan finishes. Avoid
  // replacing an already reset file when that scan did not write cursors.
  const cached = cursorsCache.get(dataDir);
  if (!cached?.stamp || !matchesCursorJson(next, cached.serialized)) {
    await writeFileAtomic(join(dataDir, 'cursors.json'), JSON.stringify(next) + '\n');
  }
  resetCursorsCache(dataDir);
}

/** Reset incremental cursors + local queue so the next sync can re-collect. */
export async function resetLocalUsageCache(dataDir: string): Promise<void> {
  await withDataTransaction(dataDir, async () => {
    await writeFileAtomic(join(dataDir, 'cursors.json'), '{}\n');
    resetCursorsCache(dataDir);
    await clearQueueBuckets(dataDir);
    await unlink(join(dataDir, RECOVERY_FILE)).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
  });
}

export async function appendBuckets(
  dataDir: string,
  buckets: QueueBucket[],
): Promise<void> {
  if (!buckets.every(validStoredBucket)) throw new Error('Invalid usage batch');
  return withDataTransaction(dataDir, () => appendBucketsUnlocked(dataDir, buckets));
}

export async function commitUsageBatch(dir: string, rows: QueueBucket[], cursors: CursorsFile): Promise<void> {
  await withDataTransaction(dir, async () => {
    const marker = join(dir, PENDING_BATCH);
    const staged = join(dir, NEXT_CURSORS);
    const file = join(dir, 'cursors.json');
    const serialized = JSON.stringify(cursors);
    const cursorJson = serialized + '\n';
    const batch = encodeUsageBatch(rows, cursorJson);
    await writeFileAtomic(staged, cursorJson);
    await writeFileAtomic(marker, batch);
    await appendBucketsUnlocked(dir, rows);
    await renameReplacing(staged, file);
    await unlink(marker);
    cursorsCache.set(dir, { value: cursors, serialized, stamp: await cursorStamp(file) });
  });
}

export async function loadCursors(dataDir: string): Promise<CursorsFile> {
  const file = join(dataDir, 'cursors.json');
  const stamp = await cursorStamp(file);
  if (!stamp && process.platform === 'win32') {
    // Windows can report ENOENT for a descendant of a file. Check the nearest
    // existing ancestor only when the cursor file itself could not be found.
    let ancestor = resolve(dataDir);
    for (;;) {
      const info = await stat(ancestor).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (info) {
        if (!info.isDirectory()) {
          throw Object.assign(new Error(`Cursor path has a non-directory ancestor: ${ancestor}`), {
            code: 'ENOTDIR', path: file,
          });
        }
        break;
      }
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
  }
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
