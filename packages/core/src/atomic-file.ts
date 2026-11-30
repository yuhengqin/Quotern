import { randomUUID } from 'node:crypto';
import { rename, stat, unlink, writeFile } from 'node:fs/promises';

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
/** Backs off to ~5.7s total; a slow scanner outlasted a 0.8s ladder on CI. */
const RENAME_RETRY_DELAYS_MS = [
  5, 10, 20, 40, 80, 120, 160, 200, 250, 300, 400, 500, 600, 800, 1000, 1200,
];

/**
 * `rename` over an existing path is an atomic replace on POSIX, but on Windows
 * it fails with EPERM/EACCES/EBUSY while any handle to the destination is still
 * open — a reader that has not closed yet, an indexer, or a virus scanner
 * touching the file we just wrote. Retry to wait out the other handle.
 */
/** Exported for safely replacing persisted JSON/state files without in-place overwrite. */
export async function renameReplacing(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !RENAME_RETRY_CODES.has(code)) {
        // Keep `code` and the stack; only note that waiting did not help, so a
        // report distinguishes "lost a race" from "blocked the whole time".
        if (attempt > 0 && error instanceof Error) {
          error.message = `${error.message} (still ${code} after ${attempt} retries)`;
        }
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

export interface AtomicWriteIo {
  writeTemp?: (path: string, content: string, mode: number) => Promise<void>;
  renameFile?: (from: string, to: string) => Promise<void>;
}

/**
 * Atomically replace `filePath` via a unique temp file (`flag: 'wx'`) + `renameReplacing`.
 * Never falls back to overwriting `filePath` in place when temp write or rename fails.
 */
export async function writeFileAtomicReplacing(
  filePath: string,
  content: string,
  options: { mode?: number; io?: AtomicWriteIo } = {},
): Promise<void> {
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const mode = options.mode ?? await stat(filePath).then((info) => info.mode & 0o777).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return 0o600;
    throw error;
  });
  const writeTemp = options.io?.writeTemp ?? ((p: string, data: string, fileMode: number) =>
    writeFile(p, data, { encoding: 'utf8', flag: 'wx', mode: fileMode }));
  const replaceFile = options.io?.renameFile ?? renameReplacing;
  try {
    await writeTemp(temporary, content, mode);
    await replaceFile(temporary, filePath);
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}
