import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { lock } from 'proper-lockfile';
import { PENDING_BATCH, recoverUsageBatch } from './queue/storage.js';

const held = new AsyncLocalStorage<ReadonlySet<string>>();

export class DataTransactionBusyError extends Error {}

/** Cross-process, heartbeat-backed lock shared by collection and local snapshots. */
export async function withDataTransaction<T>(dataDir: string, operation: () => Promise<T>, maxWaitMs?: number): Promise<T> {
  await mkdir(dataDir, { recursive: true });
  const dir = await realpath(dataDir);
  if (held.getStore()?.has(dir)) return operation();
  const retries = maxWaitMs === undefined
    ? { retries: 120, factor: 1, minTimeout: 500, maxTimeout: 500 }
    : { retries: Math.floor(maxWaitMs / 50), factor: 1, minTimeout: 50, maxTimeout: 50 };
  const release = await lock(join(dir, '.data-transaction'), { realpath: false, stale: 60_000, update: 5_000, retries })
    .catch(error => {
      if (maxWaitMs !== undefined && error.code === 'ELOCKED') throw new DataTransactionBusyError('Data transaction in progress', { cause: error });
      throw error;
    });
  try {
    const active = new Set([...(held.getStore() ?? []), dir]);
    return await held.run(active, async () => {
      try {
        if (existsSync(join(dir, PENDING_BATCH))) {
          await recoverUsageBatch(dir);
        }
        return await operation();
      } finally {
        active.delete(dir);
      }
    });
  }
  finally { await release(); }
}
