import type { QueueBucket, SyncStatus, TudConfig } from '../types.js';
import { withDataTransaction } from '../data-transaction.js';
import type { LocalQuotaRuntime } from './quota-api.js';
import type { QuotaState } from '../quota/shared/quota.js';
import { AggregateCache } from '../aggregate-cache.js';
import { aggregateUsageSummary } from '../aggregate.js';
import {
  daysAgoIso,
  isLocalRangeDays,
  resolveLocalCollectSince,
  saveCollectRange,
} from '../config.js';
import { isClaudeHookConfigured } from '../hooks/claude.js';
import { isCodexHookConfigured } from '../hooks/codex.js';
import { notifyScriptPath, pollIntervalLabel, pollIntervalSeconds } from '../paths.js';
import {
  clearCursors,
  loadRecentBuckets,
  filterSince,
  loadCursors,
} from '../queue/index.js';
import type { SyncSourceId } from '../sync/sources.js';
import { bucketKey } from '../queue/keys.js';
import { activeRecoveryRows, mergeRecoveryRows, readRecoveryRows, recoveryFloor } from '../usage-recovery.js';
import {
  syncAll,
  syncSummary,
  collectWrittenBuckets,
  type SyncResult,
} from '../sync/index.js';

/** Only Antigravity uses the bucket project as a session ID. Per-request costs still come from session observations. */
export type SessionUsageRow = Pick<QueueBucket, 'source' | 'hour_start' | 'total_tokens' | 'conversation_count'
  | keyof import('../pricing/request-pricing.js').TokenParts> & Partial<Pick<QueueBucket, 'project' | 'model'>>;

export class BucketStore {
  /**
   * Queue files are append-only. Keep the latest row per bucket in memory so
   * hook-driven syncs can apply their small delta without rescanning history.
   */
  private rows = new Map<string, QueueBucket>();
  private revision = 0;
  private recovered: QueueBucket[] = [];
  private activeRecovery: QueueBucket[] = [];
  private displaySince = '';
  private earliestRecovery = '';
  private projected: QueueBucket[] | null = null;

  async reload(dataDir: string, statsSince: string): Promise<void> {
    const recovered = await readRecoveryRows(dataDir);
    const rows = await loadRecentBuckets(dataDir, recovered.length ? '0001-01-01T00:00:00.000Z' : statsSince);
    this.replace(rows, recovered, statsSince);
  }

  replace(rows: QueueBucket[], recovered: QueueBucket[], statsSince: string): void {
    this.rows = new Map(rows.map((row) => [bucketKey(row), row]));
    this.recovered = recovered;
    this.earliestRecovery = recovered.length ? recoveryFloor('9999-12-31T23:59:59.999Z', recovered) : '';
    this.displaySince = this.reportSince(statsSince);
    this.updateRecovery();
    this.revision++;
  }

  getRows(): QueueBucket[] {
    this.projected ??= Array.from(this.rows.values());
    if (!Object.isFrozen(this.projected)) Object.freeze(this.projected);
    return this.projected;
  }

  getSessionRows(): readonly SessionUsageRow[] {
    return this.getRows();
  }

  reportSince(collectSince: string): string {
    return this.earliestRecovery && Date.parse(this.earliestRecovery) < Date.parse(collectSince) ? this.earliestRecovery : collectSince;
  }

  /** Imported requests keep an additional, date-filtered view of the queue. */
  expandRecoveryWindow(collectSince: string): boolean {
    if (!this.recovered.length) return false;
    const since = this.reportSince(collectSince);
    if (since !== this.displaySince) {
      this.displaySince = since;
      this.updateRecovery();
      this.revision++;
    }
    return true;
  }

  private updateRecovery(): QueueBucket[] {
    if (!this.recovered.length) { this.projected = null; this.activeRecovery = []; return []; }
    const previous = new Set(this.activeRecovery);
    this.activeRecovery = activeRecoveryRows(this.rows.values(), this.recovered);
    const active = new Set(this.activeRecovery);
    this.projected = filterSince(mergeRecoveryRows([...this.rows.values()], this.activeRecovery), this.displaySince);
    return [...this.activeRecovery.filter(row => !previous.has(row)), ...[...previous].filter(row => !active.has(row))];
  }

  getRevision(): number { return this.revision; }

  async refresh(dataDir: string, statsSince: string): Promise<void> {
    await this.reload(dataDir, statsSince);
  }

  apply(buckets: QueueBucket[]): QueueBucket[] {
    for (const bucket of buckets) {
      this.rows.set(bucketKey(bucket), bucket);
    }
    if (!buckets.length) return [];
    this.revision++;
    return [...buckets, ...this.updateRecovery()];
  }
}

export interface LocalApiDeps {
  cliInstance?: string;
  sessionActions?: import('../session-actions.js').SessionActionRuntime;
  /** Only the in-process Desktop transport may use the synthetic tud.local Host. */
  sessionActionsIpc?: boolean;
  /** Explicit opt-in; demo startup supplies only this immutable in-memory snapshot. */
  demo?: import('../demo/types.js').DemoSnapshot;
  quota?: LocalQuotaRuntime;
  /** Electron exposes quota through IPC while sharing account labels locally. */
  getQuotaState?(): QuotaState | null;
  /** Desktop keeps quota separately from the CLI data directory. */
  desktopQuotaDirectory?: string;
  usageRecoveryEnabled?: boolean | (() => boolean);
  dataDir: string;
  getConfig: () => TudConfig;
  bucketStore: BucketStore;
  /** Closed-day aggregate cache; when set, usage APIs avoid full-row scans. */
  aggregateCache?: AggregateCache;
  /**
   * Shared sync runner (poll + notify + manual). When set, `runSync` uses it
   * so overlapping syncs coalesce instead of double-scanning.
   */
  runSyncViaRunner?: (
    reason: string,
    source?: string,
  ) => Promise<SyncResult[]>;
  forwardRange?: (days: number, custom: boolean) => Promise<{
    expanded: boolean; synced: boolean; results: SyncResult[];
  }>;
  onSync?: (source?: string) => Promise<void>;
  onConfigChange?: (config: TudConfig) => void;
  onPricingChange?: () => void;
  /**
   * Fired right after cursors.json was cleared for a backfill. Processes that
   * cache cursors elsewhere (Desktop sync worker) must drop their copy here,
   * otherwise they keep replaying stale offsets and skip the rescan.
   */
  onCursorsCleared?: () => void | Promise<void>;
  getHookStatus?: () => Promise<HookStatus>;
}

export interface HookStatus {
  claude: boolean;
  codex: boolean;
}

// These three parsers have no entry in the existing sync-status response.
type PollStatusSource = Exclude<SyncSourceId, 'claude' | 'codex' | 'cursor' | 'qwenwork' | 'command-code' | 'minimax-code'>;
const pollMessages = {
  qoder: 'Qoder / Qoder CN 使用本地 SQLite / transcript，定时轮询同步',
  trae: 'Trae 国际版通过本机登录态拉取官网用量，Trae CN / 本地 SQLite 需 SQLCipher 密钥（~/.quotern/trae-keys/），定时轮询同步',
  deveco: 'DevEco Code 读取 deveco.db 的 session_message / message，定时轮询同步',
  'codearts-agent': 'CodeArts Agent 读取 ~/.codeartsdoer/codearts-data/opencode.db，定时轮询同步',
  gemini: 'Gemini CLI 读取 ~/.gemini/tmp 会话，定时轮询同步',
  muse: 'Muse Code 读取本地 session.jsonl，定时轮询同步',
  opencode: 'OpenCode 读取 opencode.db 的 session_message / message，或 storage/message，定时轮询同步',
  copilot: 'GitHub Copilot CLI 读取 ~/.copilot/session-state，定时轮询同步',
  antigravity: 'Antigravity 读取 ~/.gemini/{antigravity,antigravity-ide,antigravity-cli}/brain transcript（估算 token），定时轮询同步',
  openclaw: 'OpenClaw 读取 ~/.openclaw*/agents/*/sessions，定时轮询同步',
  autoclaw: 'AutoClaw 读取 ~/.openclaw-autoclaw*/agents/*/sessions，定时轮询同步',
  hermes: 'Hermes 读取 ~/.hermes/**/state.db，定时轮询同步',
  zcode: 'ZCode 读取 ~/.zcode/cli/db/db.sqlite，定时轮询同步',
  dsh: 'DeepSeek Harness 读取 ~/.dsh/sessions/**/session.jsonl.zstd，定时轮询同步',
  kinetaios: 'KinetAios 读取其数据目录 history.db 的 cost_log（真实 USD），定时轮询同步',
  pi: 'pi 读取 ~/.pi/agent/sessions，定时轮询同步',
  'pi-desktop': 'PI-Desktop 读取 ~/.pi-desktop/pi.sqlite 的 turns 用量，定时轮询同步',
  kimi: 'Kimi / Kimi Code 读取 wire.jsonl，定时轮询同步',
  roocode: 'Roo Code 读取 VS Code globalStorage tasks/ui_messages.json，定时轮询同步',
  droid: 'Droid 读取 ~/.factory/sessions/*.settings.json，定时轮询同步',
  kiro: 'Kiro CLI 读取 sessions/cli 与 kiro-cli SQLite，定时轮询同步',
  cline: 'Cline 读取 SDK sessions/messages.json 与 VS Code globalStorage ui_messages.json，定时轮询同步',
  amp: 'Amp 读取 ~/.local/share/amp/threads T-*.json，定时轮询同步',
  qwen: 'Qwen Code 读取 ~/.qwen/tmp 会话 JSONL，定时轮询同步',
  codebuddy: 'CodeBuddy 读取 ~/.codebuddy/projects JSONL，定时轮询同步',
  workbuddy: 'WorkBuddy 读取 ~/.workbuddy 与 ~/.workbuddy-ai 的 projects JSONL / SQLite，定时轮询同步',
  grok: 'Grok Build 读取 ~/.grok/sessions updates.jsonl 高水位差分，定时轮询同步',
  mimo: 'Mimo 读取 mimocode.db（仅 mimo/xiaomi provider），定时轮询同步',
  'every-code': 'Every Code 读取 ~/.code/sessions rollout token_count 差分，定时轮询同步',
  omp: 'OMP 读取 ~/.omp/agent/sessions JSONL（与 pi 同目录时跳过），定时轮询同步',
  'kilo-cli': 'Kilo CLI 读取 kilo.db SQLite message 表，定时轮询同步',
  kilocode: 'Kilo Code 读取 VS Code globalStorage tasks/ui_messages.json，定时轮询同步',
  goose: 'Goose 读取 sessions.db accumulated_* 累计差分，定时轮询同步',
  zed: 'Zed 读取 threads.db BLOB 累计 token 差分，定时轮询同步',
  warp: 'Warp 读取 warp.sqlite agent_conversations 累计 token 差分，定时轮询同步',
  'wps-comate': 'WPS Comate 读取 ~/.wpscomate/agent/task-sessions JSONL，定时轮询同步',
} satisfies Record<PollStatusSource, string>;

const sourceCounts = new WeakMap<QueueBucket[], Map<string, number>>();

export function buildSyncStatus(
  config: TudConfig,
  rows: QueueBucket[],
  hooks: HookStatus,
  cursorError?: string | null,
): SyncStatus {
  let counts = sourceCounts.get(rows);
  if (!counts) {
    counts = new Map<string, number>();
    for (const { source } of rows) counts.set(source, (counts.get(source) ?? 0) + 1);
    if (Object.isFrozen(rows)) sourceCounts.set(rows, counts);
  }

  return {
    lastSyncAt: config.lastSyncAt ?? null,
    statsSince: config.statsSince,
    pollIntervalSeconds: pollIntervalSeconds(),
    sources: {
      claude: {
        status: 'ok',
        rows: counts.get('claude') ?? 0,
        hook: hooks.claude ? 'active' : 'failed',
        syncMode: hooks.claude ? 'hook' : 'poll',
        ...(!hooks.claude
          ? { message: `Hook 未注册成功，将使用定时轮询（${pollIntervalLabel()}）同步` }
          : {}),
      },
      codex: {
        status: 'ok',
        rows: counts.get('codex') ?? 0,
        hook: hooks.codex ? 'active' : 'failed',
        syncMode: hooks.codex ? 'hook' : 'poll',
        ...(!hooks.codex
          ? { message: `Hook 未注册成功，将使用定时轮询（${pollIntervalLabel()}）同步` }
          : {}),
      },
      cursor: {
        status: cursorError ? 'skipped' : 'ok',
        rows: counts.get('cursor') ?? 0,
        hook: 'unsupported',
        syncMode: 'poll',
        message: `Cursor 无本地 Hook，将使用定时轮询（${pollIntervalLabel()}）同步`,
        ...(cursorError ? { error: cursorError } : {}),
      },
      ...Object.fromEntries(Object.entries(pollMessages).map(([source, message]) => [
        source, { status: 'ok', rows: counts.get(source) ?? 0, hook: 'unsupported', syncMode: 'poll', message },
      ])),
    },
  };
}

export async function getHookStatus(dataDir: string): Promise<HookStatus> {
  const notifyPath = notifyScriptPath(dataDir);
  try {
    const [claude, codex] = await Promise.all([
      isClaudeHookConfigured(notifyPath),
      isCodexHookConfigured(notifyPath),
    ]);
    return { claude, codex };
  } catch {
    return { claude: false, codex: false };
  }
}

/** @deprecated Use getHookStatus */
export async function getHookActive(dataDir: string): Promise<boolean> {
  const status = await getHookStatus(dataDir);
  return status.claude;
}

export function getUsageSummary(config: TudConfig, rows: QueueBucket[]) {
  return aggregateUsageSummary(rows, resolveLocalCollectSince(config));
}

/** Apply sync deltas into BucketStore + AggregateCache without full queue reload. */
export async function applySyncResults(
  deps: LocalApiDeps,
  results: SyncResult[],
): Promise<QueueBucket[]> {
  const written = collectWrittenBuckets(results);
  const touched = deps.bucketStore.apply(written);
  if (deps.aggregateCache) {
    await deps.aggregateCache.onBucketsChanged(deps.bucketStore.getRows(), touched);
  }
  return written;
}

export async function runSync(
  deps: LocalApiDeps,
  source?: string,
  reason: 'manual' | 'backfill' = 'manual',
): Promise<ReturnType<typeof syncSummary>> {
  // Prefer shared runner so manual sync cannot overlap poll/notify.
  if (deps.runSyncViaRunner) {
    // The runner already applies results and notifies the UI exactly once
    // when data changed (afterSync / onRoundComplete). Calling `onSync` here
    // as well would broadcast a second data-synced event per manual sync.
    const results = await deps.runSyncViaRunner(reason, source);
    return syncSummary(results);
  }

  const config = deps.getConfig();
  const results = await syncAll(deps.dataDir, config, source);
  await applySyncResults(deps, results);
  if (deps.onSync) await deps.onSync(source);
  return syncSummary(results);
}

const rangeRequests = new WeakMap<BucketStore, Promise<unknown>>();

/**
 * Expand local collect floor to cover `days` (今天/7D/30D/90D).
 * When expansion is needed, clears cursors only (keeps queue) and re-syncs so
 * parsers re-read Agent logs for the wider window. Rows the rescan re-emits
 * replace their queue counterpart (see `parsedFullRescan`), so widening the
 * range backfills history without recounting what is already stored. Also
 * moves `statsSince` earlier (never later) to preserve the local history window.
 */
export async function ensureLocalCollectRange(
  deps: LocalApiDeps,
  days: number,
  custom = false,
): Promise<{
  expanded: boolean;
  config: TudConfig;
  sync: Awaited<ReturnType<typeof runSync>> | null;
}> {
  if (!isLocalRangeDays(days) && !(custom && Number.isInteger(days) && days >= 1 && days <= 365)) {
    throw new Error(`INVALID_RANGE_DAYS:${days}`);
  }

  if (deps.forwardRange) {
    const reply = await deps.forwardRange(days, custom);
    return { expanded: reply.expanded, config: deps.getConfig(), sync: reply.synced ? syncSummary(reply.results) : null };
  }
  // One owner serves the local API and forwarded range requests. Re-evaluate
  // coverage after the previous request, including when its scan failed.
  const previous = rangeRequests.get(deps.bucketStore) ?? Promise.resolve();
  const run = () => expandRange(deps, days);
  const task = previous.then(run, run);
  rangeRequests.set(deps.bucketStore, task);
  try { return await task; }
  finally { if (rangeRequests.get(deps.bucketStore) === task) rangeRequests.delete(deps.bucketStore); }
}

async function expandRange(deps: LocalApiDeps, days: number) {
  const config = deps.getConfig();
  const neededSince = daysAgoIso(days);
  const neededMs = Date.parse(neededSince);
  const current = resolveLocalCollectSince(config);
  const collectCovered = Date.parse(config.coveredBeforeBackfill ?? current) <= neededMs;
  const statsCovered = Date.parse(config.statsSince) <= neededMs;
  if (collectCovered && statsCovered) return { expanded: false, config, sync: null };

  const next = { ...config };
  if (!collectCovered) {
    next.coveredBeforeBackfill ??= Number.isFinite(Date.parse(current)) ? current : new Date().toISOString();
    if (!(Date.parse(current) <= neededMs)) next.localCollectSince = neededSince;
  }
  if (!statsCovered) next.statsSince = neededSince;
  const publish = (saved: TudConfig) => {
    const live = deps.getConfig();
    Object.assign(live, saved);
    if (!saved.coveredBeforeBackfill) delete live.coveredBeforeBackfill;
    deps.onConfigChange?.(live);
  };
  const requested = await withDataTransaction(deps.dataDir, async () => {
    const saved = await saveCollectRange(deps.dataDir, next);
    publish(saved);
    if (!collectCovered) await clearCursors(deps.dataDir);
    return saved;
  });
  if (collectCovered) return { expanded: false, config: deps.getConfig(), sync: null };

  await deps.onCursorsCleared?.();
  const target = resolveLocalCollectSince(requested);
  // Include previously hidden days even when the rescan emits no new rows
  // for them. Subsequent deltas must also use the wider view.
  if (deps.bucketStore.expandRecoveryWindow(target)) {
    await deps.aggregateCache?.rebuildFromRows(deps.bucketStore.getRows());
  }
  const sync = await runSync(deps, undefined, 'backfill');
  if (sync.ok) publish(await saveCollectRange(deps.dataDir, requested, target));
  return { expanded: true, config: deps.getConfig(), sync };
}

export async function getSyncStatusPayload(
  dataDir: string,
  config: TudConfig,
  rows: QueueBucket[],
  hooks?: HookStatus,
): Promise<SyncStatus> {
  const hookStatus = hooks ?? (await getHookStatus(dataDir));
  const cursors = await loadCursors(dataDir);
  return buildSyncStatus(config, rows, hookStatus, cursors.cursor?.lastError ?? null);
}

/**
 * Helper for CLI/Desktop: create AggregateCache, load sealed days, rebuild if empty.
 */
export async function createAggregateCache(
  dataDir: string,
  rows: QueueBucket[],
): Promise<AggregateCache> {
  const cache = new AggregateCache(dataDir);
  await cache.ensureLoaded();
  if (cache.sealedDayCount() === 0 && rows.length > 0) {
    await cache.rebuildFromRows(rows);
  } else {
    // Recovery and the sealed cache are separate files. Reseal imported dates
    // at startup even if a prior process ended before it could publish them.
    await cache.onBucketsChanged(rows, await readRecoveryRows(dataDir), true);
  }
  return cache;
}

/** Wire a createSyncRunner afterSync that applies deltas (no full refresh). */
export function createApplyAfterSync(deps: {
  getBucketStore: () => BucketStore;
  getAggregateCache: () => AggregateCache | undefined;
  onApplied?: () => void;
}): (
  results: SyncResult[],
  opts?: { quiet?: boolean; forceNotify?: boolean },
) => Promise<void> {
  return async (results, opts) => {
    const written = collectWrittenBuckets(results);
    const store = deps.getBucketStore();
    const cache = deps.getAggregateCache();
    const touched = store.apply(written);
    // History (`date < today`) is read only from the sealed cache. Yesterday is
    // still "today" until midnight, so an empty poll after the day rolls never
    // reaches onBucketsChanged and the panel shows that day as 0 until restart.
    if (cache && (written.length > 0 || cache.needsCalendarSeal())) {
      await cache.onBucketsChanged(store.getRows(), touched);
    }
    // Skip Renderer poke when sync wrote nothing (unless forceNotify for round end).
    if (opts?.quiet) return;
    if (written.length > 0 || results.some((result) => result.sessionsChanged) || opts?.forceNotify) {
      deps.onApplied?.();
    }
  };
}
