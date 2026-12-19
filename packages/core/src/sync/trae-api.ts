import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomicReplacing } from '../atomic-file.js';
import { localEvidence } from '../local-metrics.js';
import { readTraeAccount, hasTraeGlobalStorage, TRAE_USAGE_COLLECTOR } from '../parsers/trae-account.js';
import { fetchTraeUsage } from '../parsers/trae-usage.js';
import { commitUsageBatch, loadBucketsForRange, loadCursors } from '../queue/index.js';
import { bucketKey } from '../queue/keys.js';
import { localDateAndHour } from '../timezone.js';
import type { CursorsFile, QueueBucket } from '../types.js';
import type { SyncResult } from './index.js';

/** Zero previous API rows whose local date overlaps the local SQLite recovery. */
export function retractTraeApiSnapshot(
  existing: QueueBucket[],
  since: string,
  coveredDates?: ReadonlySet<string>,
  timeZone?: string,
): QueueBucket[] {
  if (coveredDates && coveredDates.size === 0) return [];
  const changed: QueueBucket[] = [];
  for (const previous of existing) {
    if (previous.source !== 'trae' || previous.collector !== TRAE_USAGE_COLLECTOR || Date.parse(previous.hour_start) < Date.parse(since)) continue;
    if (coveredDates && !coveredDates.has(localDateAndHour(previous.hour_start, timeZone).date)) continue;
    if (previous.total_tokens === 0 && !previous.reported_cost_usd && !previous.conversation_count) continue;
    const next: QueueBucket = {
      ...previous, snapshot: { basis: 'trae-local-day' }, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0, total_tokens: 0, conversation_count: 0, reported_cost_usd: 0, local_metrics: localEvidence(0),
    };
    if (JSON.stringify(next) !== JSON.stringify(previous)) changed.push(next);
  }
  return changed;
}

/** Absolute replacement (including retractions); queue append wins on replay. */
export function replaceTraeSnapshot(existing: QueueBucket[], fresh: QueueBucket[], since: string): QueueBucket[] {
  const replacement = new Map(fresh.map(row => [bucketKey(row), row]));
  const changed: QueueBucket[] = [];
  for (const previous of existing) {
    if (previous.source !== 'trae' || ![TRAE_USAGE_COLLECTOR, 'trae-ide', ''].includes(previous.collector ?? '') || Date.parse(previous.hour_start) < Date.parse(since)) continue;
    if (!replacement.has(bucketKey(previous)) && previous.total_tokens === 0 && !previous.reported_cost_usd && !previous.conversation_count) continue;
    const next = replacement.get(bucketKey(previous)) ?? {
      ...previous, snapshot: { basis: 'trae-api' as const }, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0, total_tokens: 0, conversation_count: 0, reported_cost_usd: 0, local_metrics: localEvidence(0),
    };
    replacement.delete(bucketKey(previous));
    if (JSON.stringify(next) !== JSON.stringify(previous)) changed.push(next);
  }
  return [...changed, ...replacement.values()];
}

type TraeSyncState = { identity?: string; attemptIdentity: string; since: string; attemptedAt: number };

export async function syncTraeApi(dataDir: string, statsSince: string, minIntervalMs = 0, shared?: CursorsFile): Promise<{ ownsGlobal: boolean; relinquishedGlobal?: boolean; unavailable?: boolean; result: SyncResult }> {
  const result: SyncResult = { source: 'trae', eventsParsed: 0, filesProcessed: 0, bucketsWritten: 0, writtenBuckets: [] };
  // Kept outside parser cursors: range backfills clear cursors.json.
  const statePath = join(dataDir, 'trae-usage-state.json');
  let previous: TraeSyncState | undefined;
  try { previous = JSON.parse(await readFile(statePath, 'utf8')) as TraeSyncState; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Trae 同步状态无法读取，已保留用量。请检查数据目录。');
  }
  const saveState = async (state: TraeSyncState) => {
    await mkdir(dataDir, { recursive: true });
    await writeFileAtomicReplacing(statePath, JSON.stringify(state), { mode: 0o600 });
  };
  const installed = hasTraeGlobalStorage();
  if (!installed && !previous) return { ownsGlobal: false, result };
  // Once an API snapshot exists, a failed account switch must not fall back
  // to local rows. Only a confirmed sign-out releases ownership.
  const ownsGlobal = Boolean(previous?.identity);
  let publishing = false;
  try {
    const account = await readTraeAccount();
    if (!account) {
      const relinquishedGlobal = Boolean(previous?.identity);
      if (relinquishedGlobal) {
        await saveState({ attemptIdentity: '', since: statsSince, attemptedAt: Date.now() });
      }
      result.error = 'Trae 国际版未登录，请打开 Trae 后登录；官网用量与数据库密钥无关。';
      return { ownsGlobal: false, ...(relinquishedGlobal ? { relinquishedGlobal: true } : {}), result };
    }
    if (previous?.attemptIdentity === account.identity && previous.since === statsSince && Date.now() - previous.attemptedAt < minIntervalMs) {
      return { ownsGlobal, unavailable: !ownsGlobal, result: { ...result, skipped: true } };
    }
    // Persist backoff on failures too. Do not persist credentials or raw sessions.
    const state: TraeSyncState = { identity: previous?.identity, attemptIdentity: account.identity, since: statsSince, attemptedAt: Date.now() };
    await saveState(state);
    const fresh = await fetchTraeUsage(account, statsSince);
    if ((await readTraeAccount())?.identity !== account.identity) throw new Error('TRAE_ACCOUNT_CHANGED');
    for (const row of fresh) row.snapshot = { basis: 'trae-api', ...(account.accountRef ? { accountRef: account.accountRef } : {}) };
    publishing = true;
    const existing = await loadBucketsForRange(dataDir, statsSince);
    const changes = replaceTraeSnapshot(existing, fresh, statsSince);
    if (changes.length) {
      const cursors = shared ?? await loadCursors(dataDir);
      if (cursors.trae?.seenHashes) cursors.trae.seenHashes = cursors.trae.seenHashes.filter(hash => !hash.startsWith('trae-ide:'));
      await commitUsageBatch(dataDir, changes, cursors);
    }
    await saveState({ ...state, identity: account.identity });
    result.writtenBuckets = changes;
    result.bucketsWritten = changes.length;
    result.eventsParsed = fresh.length;
    result.filesProcessed = 1;
  } catch (error) {
    if (publishing) throw error;
    const code = error instanceof Error ? error.message : '';
    result.error = code === 'TRAE_STORAGE_UNREADABLE' ? '无法读取 Trae 登录状态，已保留官网用量。请检查客户端后重新同步。'
      : code === 'TRAE_ACCESS_DENIED' ? '当前账号无权读取 Trae 国际版用量。'
      : code === 'TRAE_AUTH_EXPIRED' ? 'Trae 国际版登录已过期，请在 Trae 中重新登录。'
      : code === 'TRAE_CACHE_WRITE_UNVERIFIED' ? 'Trae 返回了尚未验证的缓存 Token 口径，已保留上次用量。'
      : '暂时无法读取 Trae 国际版官网用量，已保留上次数据。请检查网络及 Trae 登录状态。';
    return { ownsGlobal, unavailable: true, result };
  }
  return { ownsGlobal: true, result };
}
