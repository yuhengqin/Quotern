import { execFileSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);

let nodeSqlite: { DatabaseSync?: new (path: string, opts?: { readOnly?: boolean }) => SqliteDb } | null | undefined;

interface SqliteDb {
  prepare(sql: string): { all(): Record<string, unknown>[] };
  close(): void;
}

const MAX_QUERY_CACHE_ENTRIES = 64;
const activeSnapshotPaths = new Set<string>();

function getNodeSqlite() {
  if (nodeSqlite !== undefined) return nodeSqlite;
  try {
    const prevEmit = process.emitWarning;
    process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
      const opts = rest[0];
      const type = typeof opts === 'object' && opts ? (opts as { type?: string }).type : opts;
      const name = typeof warning === 'object' && warning ? warning.name : undefined;
      if ((type === 'ExperimentalWarning' || name === 'ExperimentalWarning') && String(warning).includes('SQLite')) {
        return;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (prevEmit as (...args: any[]) => void).call(process, warning, ...rest);
    }) as typeof process.emitWarning;
    try {
      nodeSqlite = require('node:sqlite') as typeof nodeSqlite;
    } finally {
      process.emitWarning = prevEmit;
    }
  } catch {
    nodeSqlite = null;
  }
  return nodeSqlite;
}

function openNodeSqlite(dbPath: string): SqliteDb | null {
  const mod = getNodeSqlite();
  if (!mod?.DatabaseSync) return null;
  try {
    return new mod.DatabaseSync(dbPath, { readOnly: true });
  } catch (err) {
    if (isSqliteLockError(err)) throw err;
    return null;
  }
}

function queryViaCli(
  dbPath: string,
  sql: string,
  { timeout = 30_000, maxBuffer = 100 * 1024 * 1024, readOnly = false }: { timeout?: number; maxBuffer?: number; readOnly?: boolean } = {},
): Record<string, unknown>[] {
  // Capture stderr so sqlite3 errors (e.g. missing tables) do not leak to the
  // parent console; callers already treat query failures as best-effort.
  const out = execFileSync('sqlite3', [...(readOnly ? ['-readonly'] : []), '-json', dbPath, sql], {
    encoding: 'utf-8',
    maxBuffer,
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const trimmed = out.trim();
  if (!trimmed || trimmed === '[]') return [];
  return JSON.parse(trimmed) as Record<string, unknown>[];
}

function dbFileStamp(dbPath: string): string {
  try {
    const st = statSync(dbPath);
    let wal = '0';
    let journal = '0';
    try {
      const w = statSync(`${dbPath}-wal`);
      wal = `${w.mtimeMs}:${w.size}`;
    } catch {
      // no WAL
    }
    try {
      const j = statSync(`${dbPath}-journal`);
      journal = `${j.mtimeMs}:${j.size}`;
    } catch {
      // no rollback journal
    }
    return `${st.mtimeMs}:${st.size}:${wal}:${journal}`;
  } catch {
    return 'missing';
  }
}

const sqliteQueryCache = new Map<string, { stamp: string; rows: Record<string, unknown>[] }>();

/** Test seam. */
export function resetSqliteQueryCache(): void {
  sqliteQueryCache.clear();
}

/** Test seam. */
export function sqliteQueryCacheSize(): number {
  return sqliteQueryCache.size;
}

export function queryDbJson(
  dbPath: string,
  sql: string,
  opts?: { timeout?: number; maxBuffer?: number; readOnly?: boolean },
): Record<string, unknown>[] {
  const cacheable = !activeSnapshotPaths.has(dbPath);
  const stamp = cacheable ? dbFileStamp(dbPath) : 'missing';
  const key = `${dbPath}\n${sql}`;
  if (cacheable && stamp !== 'missing') {
    const hit = sqliteQueryCache.get(key);
    if (hit && hit.stamp === stamp) {
      sqliteQueryCache.delete(key);
      sqliteQueryCache.set(key, hit);
      return hit.rows;
    }
  }

  const db = openNodeSqlite(dbPath);
  let rows: Record<string, unknown>[];
  if (db) {
    try {
      rows = db.prepare(sql).all();
    } finally {
      db.close();
    }
  } else {
    rows = queryViaCli(dbPath, sql, opts);
  }
  if (cacheable && stamp !== 'missing') {
    if (sqliteQueryCache.has(key)) sqliteQueryCache.delete(key);
    sqliteQueryCache.set(key, { stamp, rows });
    while (sqliteQueryCache.size > MAX_QUERY_CACHE_ENTRIES) {
      const oldest = sqliteQueryCache.keys().next().value;
      if (oldest === undefined) break;
      sqliteQueryCache.delete(oldest);
    }
  }
  return rows;
}

export function isSqliteLockError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as NodeJS.ErrnoException;
  const msg = e.message ?? '';
  const code = e.code ?? '';
  if (code === 'EBUSY') return true;
  if (
    (code === 'EPERM' || code === 'EACCES') &&
    /copyfile|open|resource busy|locked|operation not permitted/i.test(msg)
  ) {
    return true;
  }
  return /database is locked|SQLITE_BUSY|resource busy or locked|being used by another process|unable to open database file/i.test(
    msg,
  );
}

/** Copying a multi-GB DB (e.g. Cursor's state.vscdb) to tmp would cause a huge IO/CPU spike. */
const MAX_SNAPSHOT_BYTES = 512 * 1024 * 1024;

function snapshotSourceInfo(dbPath: string): { stamp: string; totalBytes: number } | null {
  try {
    const main = statSync(dbPath);
    let totalBytes = main.size;
    const parts = [`db:${main.size}:${main.mtimeMs}:${main.ctimeMs}`];
    for (const suffix of ['-journal', '-wal', '-shm']) {
      const companion = `${dbPath}${suffix}`;
      try {
        const st = statSync(companion);
        totalBytes += st.size;
        parts.push(`${suffix}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`);
      } catch {
        parts.push(`${suffix}:missing`);
      }
    }
    return { stamp: parts.join('|'), totalBytes };
  } catch {
    return null;
  }
}

/** Roll back uncommitted hot-journal / WAL frames on the isolated temp copy only. */
function recoverTempSnapshot(snapshotPath: string): void {
  const mod = getNodeSqlite();
  if (mod?.DatabaseSync) {
    const db = new mod.DatabaseSync(snapshotPath);
    try {
      db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').all();
    } finally {
      db.close();
    }
    return;
  }
  execFileSync('sqlite3', [snapshotPath, 'SELECT 1 FROM sqlite_master LIMIT 1;'], {
    encoding: 'utf-8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const ROLLBACK_JOURNAL_MAGIC = Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]);
const WAL_MAGIC_1 = 0x377f0682;
const WAL_MAGIC_2 = 0x377f0683;

function readFilePrefix(filePath: string, length: number): Buffer | null {
  try {
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(length);
      let total = 0;
      while (total < length) {
        const bytesRead = readSync(fd, buf, total, length - total, total);
        if (bytesRead <= 0) break;
        total += bytesRead;
      }
      return buf.subarray(0, total);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function isPowerOfTwoInRange(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max && (value & (value - 1)) === 0;
}

/**
 * Only snapshot locked SQLite DBs when their header and companion file prove
 * uncommitted writes are governed by an active on-disk journal or WAL rather
 * than a stale PERSIST/TRUNCATE leftover while another writer uses MEMORY/OFF.
 */
function hasRecoverableCompanion(dbFilePath: string): boolean {
  const header = readFilePrefix(dbFilePath, 20);
  if (!header || header.length < 20 || !header.subarray(0, 16).equals(SQLITE_HEADER_MAGIC)) {
    return false;
  }
  const writeVersion = header[18];
  const readVersion = header[19];
  if (writeVersion === 2 && readVersion === 2) {
    const walPath = `${dbFilePath}-wal`;
    if (!existsSync(walPath)) return false;
    try {
      const st = statSync(walPath);
      if (st.size === 0) return true;
      if (st.size < 32) return false;
    } catch {
      return false;
    }
    const walHeader = readFilePrefix(walPath, 32);
    if (!walHeader || walHeader.length < 32) return false;
    const magic = walHeader.readUInt32BE(0);
    return magic === WAL_MAGIC_1 || magic === WAL_MAGIC_2;
  }
  if (writeVersion === 1 && readVersion === 1) {
    const rawDbPageSize = header.readUInt16BE(16);
    const dbPageSize = rawDbPageSize === 1 ? 65536 : rawDbPageSize;
    if (!isPowerOfTwoInRange(dbPageSize, 512, 65536)) return false;
    const journalPath = `${dbFilePath}-journal`;
    if (!existsSync(journalPath)) return false;
    const journalHeader = readFilePrefix(journalPath, 28);
    if (!journalHeader || journalHeader.length < 28) return false;
    const magic = journalHeader.subarray(0, 8);
    const journalSectorSize = journalHeader.readUInt32BE(20);
    const journalPageSize = journalHeader.readUInt32BE(24);
    if (journalPageSize !== dbPageSize || !isPowerOfTwoInRange(journalSectorSize, 512, 65536)) {
      return false;
    }
    if (magic.equals(ROLLBACK_JOURNAL_MAGIC)) return true;
    // Before dirty-page cache spill, SQLite keeps the 8-byte magic zeroed while
    // populating non-zero header fields (nonce, sector size, page size); PERSIST zeroes all 28 bytes.
    return magic.every((byte) => byte === 0) && journalHeader.readUInt32BE(12) !== 0;
  }
  return false;
}

export function readSqliteWithSnapshot<T>(
  dbPath: string,
  query: (snapshotPath: string) => T,
): T {
  try {
    return query(dbPath);
  } catch (err) {
    if (!isSqliteLockError(err)) throw err;
    const before = snapshotSourceInfo(dbPath);
    if (!before || before.totalBytes > MAX_SNAPSHOT_BYTES) throw err;
    if (!hasRecoverableCompanion(dbPath)) throw err;
    const snapshotDir = mkdtempSync(join(tmpdir(), 'quotern-sqlite-'));
    const snapshotPath = join(snapshotDir, 'state.vscdb');
    try {
      copyFileSync(dbPath, snapshotPath);
      let copiedCompanion = false;
      for (const suffix of ['-journal', '-wal']) {
        const companion = `${dbPath}${suffix}`;
        if (existsSync(companion)) {
          copyFileSync(companion, `${snapshotPath}${suffix}`);
          copiedCompanion = true;
        }
      }
      const after = snapshotSourceInfo(dbPath);
      if (!after || after.stamp !== before.stamp || !copiedCompanion) throw err;
      if (!hasRecoverableCompanion(snapshotPath)) throw err;
      try {
        recoverTempSnapshot(snapshotPath);
      } catch {
        throw err;
      }
      activeSnapshotPaths.add(snapshotPath);
      return query(snapshotPath);
    } finally {
      activeSnapshotPaths.delete(snapshotPath);
      rmSync(snapshotDir, { recursive: true, force: true });
    }
  }
}

/** True when `table` exists in the SQLite database (best-effort; false on error). */
export function sqliteTableExists(dbPath: string, table: string): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) return false;
  try {
    const rows = readSqliteWithSnapshot(dbPath, (snap) =>
      queryDbJson(
        snap,
        `SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='${table}' LIMIT 1`,
      ),
    );
    return rows.length > 0;
  } catch {
    return false;
  }
}
