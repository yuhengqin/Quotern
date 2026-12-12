import { localEvidence, mergeLocalEvidence } from '../local-metrics.js';
import { mergeTokenQuality } from '../token-quality.js';
import { mergePricingRequests, partitionRequestEvidence, TOKEN_FIELDS } from '../pricing/request-pricing.js';
import { resolveLocalCollectSince, setLastSyncAt } from '../config.js';
import { localDateAndHour } from '../timezone.js';
import type { CursorsFile, QueueBucket, TudConfig } from '../types.js';
import { CURSOR_POLL_MIN_FETCH_INTERVAL_MS, SYNC_SOURCE_GAP_MS, syncLogPath } from '../paths.js';
import { measureCpuPhase } from '../debug-log.js';
import { isSyncSourcePresent } from './source-presence.js';
import { resolveDirectSyncSource, SYNC_SOURCE_IDS } from './sources.js';
import { parseClaudeIncremental } from '../parsers/claude.js';
import { syncSessionSource } from '../session-collector.js';
import { parseCommandCodeIncremental } from '../parsers/command-code.js';
import { parseCodexIncremental } from '../parsers/codex.js';
import { parseCursorIncremental } from '../parsers/cursor.js';
import { parseQoderIncremental } from '../parsers/qoder.js';
import { retractTraeApiSnapshot, syncTraeApi } from './trae-api.js';
import { TRAE_USAGE_COLLECTOR } from '../parsers/trae-account.js';
import { parseTraeIncremental, TRAE_COLLECTOR_IDE } from '../parsers/trae.js';
import { parseGeminiIncremental } from '../parsers/gemini.js';
import { parseOpencodeIncremental } from '../parsers/opencode.js';
import { parseDevecoIncremental } from '../parsers/deveco.js';
import { parseCodeartsAgentIncremental } from '../parsers/codearts-agent.js';
import { parseCopilotIncremental } from '../parsers/copilot.js';
import { parseMuseIncremental } from '../parsers/muse.js';
import { parseAntigravityIncremental } from '../parsers/antigravity.js';
import { parseOpenclawIncremental } from '../parsers/openclaw.js';
import { parseAutoclawIncremental } from '../parsers/autoclaw.js';
import { parseHermesIncremental } from '../parsers/hermes.js';
import { parseZcodeIncremental } from '../parsers/zcode.js';
import { parseDshIncremental } from '../parsers/dsh.js';
import { parseKinetaiosIncremental } from '../parsers/kinetaios.js';
import { parsePiIncremental } from '../parsers/pi.js';
import { parsePiDesktopIncremental } from '../parsers/pi-desktop.js';
import { parseKimiIncremental } from '../parsers/kimi.js';
import { parseRoocodeIncremental } from '../parsers/roocode.js';
import { parseDroidIncremental } from '../parsers/droid.js';
import { parseKiroIncremental } from '../parsers/kiro.js';
import { parseClineIncremental } from '../parsers/cline.js';
import { parseAmpIncremental } from '../parsers/amp.js';
import { parseQwenIncremental } from '../parsers/qwen.js';
import { parseCodebuddyIncremental } from '../parsers/codebuddy.js';
import { parseWorkbuddyIncremental } from '../parsers/workbuddy.js';
import { parseGrokBuildIncremental } from '../parsers/grok.js';
import { parseMimoIncremental } from '../parsers/mimo.js';
import { parseEveryCodeIncremental } from '../parsers/every-code.js';
import { parseOmpIncremental, ompAgentDirCollidesWithPi } from '../parsers/omp.js';
import { parseKiloCliIncremental } from '../parsers/kilo-cli.js';
import { parseKilocodeIncremental } from '../parsers/kilocode.js';
import { parseGooseIncremental } from '../parsers/goose.js';
import { parseZedIncremental } from '../parsers/zed.js';
import { parseWarpIncremental } from '../parsers/warp.js';
import { parseQwenworkIncremental } from '../parsers/qwenwork.js';
import { parseMiniMaxCodeIncremental } from '../parsers/minimax-code.js';
import { parseWpsComateIncremental } from '../parsers/wps-comate.js';
import { withDataTransaction } from '../data-transaction.js';
import {
  commitUsageBatch,
  resetCursorsCache,
  loadBucketsForRange,
  loadCursors,
  loadRecentBuckets,
  saveCursors,
  syncMutatedCursors,
} from '../queue/index.js';
import { bucketKey, monthFromHourStart } from '../queue/keys.js';
import {
  alignUnknownIntoDominant,
  zeroBucket,
  UNKNOWN_MODEL,
  unknownAlignGroupKey,
} from '../queue/align-unknown.js';

export type SyncOutcome = 'success' | 'partial' | 'failed' | 'skipped';

export function syncOutcome(row: SyncResult): SyncOutcome {
  if (row.skipped && !row.sessionError && (!row.error || row.skipReason || row.error === 'not installed / no local data')) return 'skipped';
  if (!row.error && !row.sessionError) return 'success';
  if (row.writtenBuckets.length || row.bucketsWritten || row.sessionsChanged || (!row.skipped && !row.error)) return 'partial';
  return 'failed';
}

export function syncSummary(results: SyncResult[]) {
  const outcomes = results.map(syncOutcome);
  const issues = outcomes.includes('failed') || outcomes.includes('partial');
  const status: SyncOutcome = issues
    ? outcomes.includes('success') || outcomes.includes('partial') ? 'partial' : 'failed'
    : outcomes.includes('success') ? 'success' : 'skipped';
  return { ok: !issues, status, results: results.map((row, i) => ({ ...row, status: outcomes[i]! })) };
}

export interface SyncResult {
  skipReason?: 'absent' | 'throttled' | 'duplicate';
  source: string;
  eventsParsed: number;
  filesProcessed: number;
  bucketsWritten: number;
  /** Buckets appended to queue this sync (latest row per key). */
  writtenBuckets: QueueBucket[];
  /** Independent session metadata changed, including messages with no tokens. */
  sessionsChanged?: boolean;
  sessionError?: string;
  skipped?: boolean;
  error?: string;
}

export interface SyncSourceOptions {
  /**
   * Cursors shared across a full sync round so cursors.json is loaded once
   * instead of per channel. The round owner is responsible for the final
   * save; sources that appended buckets still persist immediately to keep
   * the dedup-state crash window as narrow as before.
   */
  sharedCursors?: CursorsFile;
  /** Passed to the cursor channel: minimum interval between remote fetches. */
  cursorMinFetchIntervalMs?: number;
}

function mergeBuckets(a: QueueBucket, b: QueueBucket): QueueBucket {
  return {
    hour_start: a.hour_start,
    source: a.source,
    model: a.model,
    project: a.project,
    ...(a.collector || b.collector
      ? { collector: a.collector || b.collector }
      : {}),
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    cached_input_tokens: a.cached_input_tokens + b.cached_input_tokens,
    cache_creation_input_tokens:
      a.cache_creation_input_tokens + b.cache_creation_input_tokens,
    reasoning_output_tokens: a.reasoning_output_tokens + b.reasoning_output_tokens,
    total_tokens: a.total_tokens + b.total_tokens,
    conversation_count: a.conversation_count + b.conversation_count,
    ...(a.local_metrics || b.local_metrics
      ? { local_metrics: mergeLocalEvidence(a.local_metrics, b.local_metrics) }
      : {}),
    ...(a.token_quality || b.token_quality
      ? { token_quality: mergeTokenQuality(a.token_quality, b.token_quality) }
      : {}),
    ...(a.pricing_requests?.length || b.pricing_requests?.length
      ? { pricing_requests: mergePricingRequests(a.pricing_requests, b.pricing_requests) }
      : {}),
    ...(a.reported_cost_usd != null || b.reported_cost_usd != null
      ? {
          reported_cost_usd:
            (a.reported_cost_usd ?? 0) + (b.reported_cost_usd ?? 0),
        }
      : {}),
  };
}

// An unknown model can have been folded into a named model in this same
// project and half-hour. Keep independent session and compaction evidence.
function prepareAnonymousReplay(working: Map<string, QueueBucket>, incoming: QueueBucket[]) {
  const replay = incoming.filter(row => row.snapshot?.basis === 'codex-replay');
  if (!replay.length) return;
  const groups = new Set(replay.map(unknownAlignGroupKey));
  const keys = new Set(replay.map(bucketKey));
  const replaced = new Set(replay.flatMap(row => row.pricing_requests?.map(fact => fact.id) ?? []));
  for (const [key, previous] of working) {
    if (previous.source !== 'codex' || previous.collector || !groups.has(unknownAlignGroupKey(previous))) continue;
    const { accepted } = partitionRequestEvidence(previous);
    const keep = accepted.filter(fact => !replaced.has(fact.id)
      && (fact.sessionRef || fact.meterKind || fact.requestInputTokens !== undefined));
    if (!keys.has(key) && keep.length === accepted.length) continue;
    const known = zeroBucket(previous);
    known.snapshot = { basis: 'codex-replay' };
    if (keep.length) {
      known.pricing_requests = keep;
      for (const fact of keep) {
        for (const field of TOKEN_FIELDS) {
          known[field] += fact[field];
          known.total_tokens += fact[field];
        }
      }
      known.conversation_count = keep.length;
      const requests = keep.filter(fact => fact.requestInputTokens !== undefined).length;
      known.local_metrics = localEvidence(requests, requests === keep.length,
        Boolean(previous.local_metrics?.cacheReadComplete), Boolean(previous.local_metrics?.cacheWriteComplete));
    }
    working.set(key, known);
  }
}

function bucketChanged(a: QueueBucket, b: QueueBucket): boolean {
  return (
    a.snapshot?.basis !== b.snapshot?.basis || a.snapshot?.accountRef !== b.snapshot?.accountRef ||
    a.input_tokens !== b.input_tokens ||
    a.output_tokens !== b.output_tokens ||
    a.cached_input_tokens !== b.cached_input_tokens ||
    a.cache_creation_input_tokens !== b.cache_creation_input_tokens ||
    a.reasoning_output_tokens !== b.reasoning_output_tokens ||
    a.reported_cost_usd !== b.reported_cost_usd ||
    a.token_quality !== b.token_quality ||
    JSON.stringify(a.local_metrics) !== JSON.stringify(b.local_metrics) ||
    JSON.stringify(a.pricing_requests) !== JSON.stringify(b.pricing_requests) ||
    a.total_tokens !== b.total_tokens ||
    a.conversation_count !== b.conversation_count
  );
}

/**
 * True when a cursors.json slot still carries incremental state (file offsets,
 * dedup ids, cumulative watermarks). Empty shells a parser leaves behind when
 * it finds nothing (`{ files: {} }`) do not count as state.
 */
function hasCursorState(value: unknown): boolean {
  if (value == null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value !== 'object') return true;
  for (const key in value as Record<string, unknown>) {
    if (key === 'cursorVersion' || key === 'meteringVersion') continue;
    if (hasCursorState((value as Record<string, unknown>)[key])) return true;
  }
  return false;
}

function statefulCursorSlots(cursors: CursorsFile): Set<string> {
  const slots = new Set<string>();
  for (const [slot, value] of Object.entries(cursors)) {
    if (hasCursorState(value)) slots.add(slot);
  }
  return slots;
}

/**
 * A parser that started the round with an empty cursor slot re-read its source
 * from the beginning, so the buckets it returns are a full snapshot of the
 * collect window — not a delta on top of what the queue already holds.
 *
 * Detected from the slot the parse just filled instead of a source→slot table:
 * every parser owns its own top-level key in cursors.json, so new sources stay
 * covered without extra bookkeeping.
 */
function parsedFullRescan(before: Set<string>, after: CursorsFile): boolean {
  for (const [slot, value] of Object.entries(after)) {
    if (!before.has(slot) && hasCursorState(value)) return true;
  }
  return false;
}

async function syncSourceBuckets(
  dataDir: string,
  config: TudConfig,
  source: string,
  parseFn: (
    cursors: Awaited<ReturnType<typeof loadCursors>>,
    statsSince: string,
  ) => Promise<{
    result: {
      buckets: QueueBucket[];
      eventsParsed: number;
      filesProcessed: number;
      fullRescan?: boolean;
      ledgerReversals?: QueueBucket[];
      replacements?: QueueBucket[];
      skipped?: boolean;
      error?: string;
    };
    cursors: Awaited<ReturnType<typeof loadCursors>>;
  }>,
  options?: {
    sharedCursors?: CursorsFile;
    snapshotCollectors?: ReadonlySet<string>;
    extraBuckets?: (ctx: {
      buckets: QueueBucket[];
      existingMap: Map<string, QueueBucket>;
    }) => QueueBucket[];
  },
): Promise<SyncResult> {
  const collectSince = resolveLocalCollectSince(config);
  const shared = options?.sharedCursors;
  let cursors = shared ?? (await loadCursors(dataDir));
  const statefulBefore = statefulCursorSlots(cursors);
  const { result, cursors: nextCursors } = await parseFn(cursors, collectSince);
  cursors = nextCursors;

  if (result.skipped) {
    if (!shared) await saveCursors(dataDir, cursors);
    return {
      source,
      eventsParsed: result.eventsParsed,
      filesProcessed: result.filesProcessed,
      bucketsWritten: 0,
      writtenBuckets: [],
      skipped: true,
      error: result.error,
    };
  }

  // No new buckets → skip queue merge/IO entirely (source fingerprint unchanged).
  if (result.buckets.length === 0 && !result.ledgerReversals?.length && !result.replacements?.length) {
    if (!shared) await saveCursors(dataDir, cursors);
    await setLastSyncAt(dataDir, config);
    return {
      source,
      eventsParsed: result.eventsParsed,
      filesProcessed: result.filesProcessed,
      bucketsWritten: 0,
      writtenBuckets: [],
      ...(result.error ? { error: result.error } : {}),
    };
  }

  // Only buckets in months touched by this incremental parser can be merged.
  // Scanning every historical queue file here turns one Codex hook event into
  // a multi-gigabyte read as the append-only queue grows.
  const affected = [...result.buckets, ...(result.ledgerReversals ?? [])];
  const replacements = result.replacements ?? [];
  const touchedMonths = Array.from(
    new Set(affected.map((bucket) => monthFromHourStart(bucket.hour_start))),
  );
  const existing = touchedMonths.length ? await loadBucketsForRange(dataDir, collectSince, touchedMonths) : [];
  const existingMap = new Map(existing.map((r) => [bucketKey(r), r]));

  // Widening the local range (7D → 90D) or running a one-shot cursor upgrade
  // re-reads from the beginning, so output is a full snapshot rather than a delta.
  const snapshot = result.fullRescan === true || parsedFullRescan(statefulBefore, cursors);

  const toAppend: QueueBucket[] = [];
  const working = new Map(existingMap);
  // Absolute prefix repairs and unread deltas must land in the same batch.
  for (const row of replacements) working.set(bucketKey(row), row);
  for (const reversal of result.ledgerReversals ?? []) {
    const key = bucketKey(reversal);
    const old = working.get(key);
    if (!old || old.input_tokens < reversal.input_tokens || old.total_tokens < reversal.total_tokens) {
      throw new Error('Codex ledger correction has no matching provisional bucket');
    }
    working.set(key, { ...old, input_tokens: old.input_tokens - reversal.input_tokens,
      total_tokens: old.total_tokens - reversal.total_tokens,
      conversation_count: Math.max(0, old.conversation_count - reversal.conversation_count) });
  }
  if (source === 'codex') prepareAnonymousReplay(working, result.buckets);
  for (const delta of result.buckets) {
    const key = bucketKey(delta);
    const prev = working.get(key);
    if (delta.snapshot?.basis === 'codex-replay' && prev) {
      working.set(key, prev.total_tokens ? { ...mergeBuckets(prev, delta), snapshot: delta.snapshot } : delta);
      continue;
    }
    const replaceBucket =
      delta.snapshot?.basis === 'zcode-rescan' ||
      (snapshot && !(source === 'codex' && result.fullRescan && delta.collector === 'codex-ledger')) ||
      Boolean(delta.collector && options?.snapshotCollectors?.has(delta.collector));
    working.set(key, replaceBucket ? delta : prev ? mergeBuckets(prev, delta) : delta);
  }
  const touched = new Set(affected.map((bucket) => unknownAlignGroupKey(bucket)));
  const everyCodeUnknownGroups = new Set<string>();
  if (source === 'codex') {
    for (const row of working.values()) {
      if (
        row.source === 'every-code' &&
        row.model === UNKNOWN_MODEL &&
        (row.total_tokens > 0 || row.conversation_count > 0)
      ) {
        everyCodeUnknownGroups.add(unknownAlignGroupKey(row));
      }
    }
  }
  const candidates = Array.from(working.values()).filter((row) => {
    if (row.source === source && touched.has(unknownAlignGroupKey(row))) return true;
    return source === 'codex' && everyCodeUnknownGroups.has(unknownAlignGroupKey(row));
  });
  const aligned = alignUnknownIntoDominant(candidates, {
    retractUnknown: true,
    contextBuckets: Array.from(working.values()),
  });
  // A repair alone must not realign unrelated unknown requests.
  for (const row of replacements) {
    if (!touched.has(unknownAlignGroupKey(row))) toAppend.push(row);
  }
  for (const bucket of aligned) {
    const key = bucketKey(bucket);
    const prev = existingMap.get(key);
    if (!prev || bucketChanged(prev, bucket)) {
      toAppend.push(bucket);
      existingMap.set(key, bucket);
    }
  }
  if (options?.extraBuckets) {
    toAppend.push(...options.extraBuckets({ buckets: result.buckets, existingMap }));
  }

  if (toAppend.length > 0) {
    await commitUsageBatch(dataDir, toAppend, cursors);
  } else if (!shared) {
    await saveCursors(dataDir, cursors);
  }
  await setLastSyncAt(dataDir, config);

  return {
    source,
    eventsParsed: result.eventsParsed,
    filesProcessed: result.filesProcessed,
    bucketsWritten: toAppend.length,
    writtenBuckets: toAppend,
    ...(result.error ? { error: result.error } : {}),
  };
}

export async function syncClaude(
  dataDir: string,
  config: TudConfig,
  opts?: SyncSourceOptions,
): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'claude', (cursors, since) =>
    parseClaudeIncremental(cursors, since, undefined, months => loadBucketsForRange(dataDir, since, months)),
    { sharedCursors: opts?.sharedCursors });
}

export async function syncCodex(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'codex', (cursors, since) => parseCodexIncremental(cursors, since, true), { sharedCursors: opts?.sharedCursors });
}

export async function syncQoder(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'qoder', parseQoderIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncTrae(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  const collectSince = resolveLocalCollectSince(config);
  const cursors = opts?.sharedCursors ?? (await loadCursors(dataDir));
  const remote = await syncTraeApi(
    dataDir,
    collectSince,
    opts?.cursorMinFetchIntervalMs ? 10 * 60_000 : 0,
    cursors,
  );
  if (remote.ownsGlobal && !remote.unavailable && cursors.trae?.seenHashes?.length) {
    // replaceTraeSnapshot zeroes prior trae-ide buckets while API owns Global,
    // so retaining stale local hashes would block restoration after an empty API logout.
    const prefix = `${TRAE_COLLECTOR_IDE}:`;
    cursors.trae.seenHashes = cursors.trae.seenHashes.filter((hash) => !hash.startsWith(prefix));
  }
  const existingTrae = !remote.ownsGlobal ? await loadBucketsForRange(dataDir, collectSince) : [];
  const hasActiveApiGlobal = existingTrae.some(
    (b) => b.source === 'trae' && b.collector === TRAE_USAGE_COLLECTOR && (b.total_tokens > 0 || (b.reported_cost_usd ?? 0) > 0),
  );
  // Backups include the queue but deliberately omit login/backoff state.
  // An unavailable service after restore is not a switch to local collection.
  const skipGlobal = remote.ownsGlobal || (remote.unavailable === true && hasActiveApiGlobal);
  const resetGlobalCursor = !skipGlobal && (hasActiveApiGlobal || remote.relinquishedGlobal === true);
  let globalLocalProcessed = false;
  let globalLocalEvents = 0;
  const local = await syncSourceBuckets(
    dataDir,
    config,
    'trae',
    async (c, statsSince) => {
      const parsed = await parseTraeIncremental(c, statsSince, {
        dataDir,
        skipGlobal,
        resetGlobalCursor,
      });
      globalLocalProcessed = Boolean(parsed.result.globalProcessed);
      globalLocalEvents = parsed.result.globalEventsParsed ?? 0;
      return parsed;
    },
    {
      sharedCursors: cursors,
      snapshotCollectors: resetGlobalCursor ? new Set([TRAE_COLLECTOR_IDE]) : undefined,
      extraBuckets: ({ buckets }) => {
        if (skipGlobal || !hasActiveApiGlobal || !globalLocalProcessed || globalLocalEvents <= 0) {
          return [];
        }
        const coveredDates = new Set(
          buckets
            .filter((bucket) => bucket.collector === TRAE_COLLECTOR_IDE)
            .map((bucket) => localDateAndHour(bucket.hour_start).date),
        );
        return retractTraeApiSnapshot(existingTrae, collectSince, coveredDates);
      },
    },
  );
  if (!opts?.sharedCursors) await saveCursors(dataDir, cursors);
  const errorParts = [local.error, remote.result.error].filter(Boolean);
  return {
    source: 'trae',
    eventsParsed: local.eventsParsed + remote.result.eventsParsed,
    filesProcessed: local.filesProcessed + remote.result.filesProcessed,
    bucketsWritten: local.bucketsWritten + remote.result.bucketsWritten,
    writtenBuckets: [...local.writtenBuckets, ...remote.result.writtenBuckets],
    ...(errorParts.length > 0 ? { error: errorParts.join('; ') } : {}),
  };
}

export async function syncGemini(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'gemini', parseGeminiIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncDeveco(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'deveco', parseDevecoIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncCodeartsAgent(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'codearts-agent', parseCodeartsAgentIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncPiDesktop(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'pi-desktop', parsePiDesktopIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncOpencode(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'opencode', parseOpencodeIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncCopilot(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'copilot', parseCopilotIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncAntigravity(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'antigravity', parseAntigravityIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncOpenclaw(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'openclaw', parseOpenclawIncremental, { sharedCursors: opts?.sharedCursors });
}

/**
 * AutoClaw sync carries a one-shot migration: legacy cursor state attributed
 * events to the agent id, current state derives projects from tool-call paths
 * (agent display name as fallback). When the parser re-reads its sources for
 * that migration (`fullRescan`), its buckets are a full snapshot of the
 * collect window, so rows replace instead of merge and stale keys of any
 * legacy project value are zeroed.
 */
export async function syncAutoclaw(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  const collectSince = resolveLocalCollectSince(config);
  const shared = opts?.sharedCursors;
  let cursors = shared ?? (await loadCursors(dataDir));
  const statefulBefore = statefulCursorSlots(cursors);
  const { result, cursors: nextCursors } = await parseAutoclawIncremental(cursors, collectSince);
  cursors = nextCursors;

  if (result.skipped) {
    if (!shared) await saveCursors(dataDir, cursors);
    return {
      source: 'autoclaw',
      eventsParsed: result.eventsParsed,
      filesProcessed: result.filesProcessed,
      bucketsWritten: 0,
      writtenBuckets: [],
      skipped: true,
      error: result.error,
    };
  }

  if (result.buckets.length === 0) {
    if (!shared) await saveCursors(dataDir, cursors);
    await setLastSyncAt(dataDir, config);
    return {
      source: 'autoclaw',
      eventsParsed: result.eventsParsed,
      filesProcessed: result.filesProcessed,
      bucketsWritten: 0,
      writtenBuckets: [],
    };
  }

  const touchedMonths = Array.from(
    new Set(result.buckets.map((bucket) => monthFromHourStart(bucket.hour_start))),
  );
  const existing = await loadBucketsForRange(dataDir, collectSince, touchedMonths);
  const existingMap = new Map(existing.map((r) => [bucketKey(r), r]));

  const snapshot = result.fullRescan === true || parsedFullRescan(statefulBefore, cursors);

  const toAppend: QueueBucket[] = [];
  const working = new Map(existingMap);
  for (const delta of result.buckets) {
    const key = bucketKey(delta);
    const prev = working.get(key);
    working.set(key, snapshot ? delta : prev ? mergeBuckets(prev, delta) : delta);
  }
  const touched = new Set(result.buckets.map((bucket) => unknownAlignGroupKey(bucket)));
  const candidates = Array.from(working.values()).filter(
    (row) => row.source === 'autoclaw' && touched.has(unknownAlignGroupKey(row)),
  );
  const aligned = alignUnknownIntoDominant(candidates, {
    retractUnknown: true,
    contextBuckets: Array.from(working.values()),
  });
  for (const bucket of aligned) {
    const key = bucketKey(bucket);
    const prev = existingMap.get(key);
    if (!prev || bucketChanged(prev, bucket)) {
      toAppend.push(bucket);
      existingMap.set(key, bucket);
    }
  }

  // Retract pre-migration rows: the full rescan re-derives those events with
  // tool-path projects, so any old key (agent ids, earlier fallbacks) that the
  // fresh snapshot does not emit must not keep counting.
  if (result.fullRescan === true) {
    const freshKeys = new Set(result.buckets.map((bucket) => bucketKey(bucket)));
    for (const row of existing) {
      if (row.source !== 'autoclaw') continue;
      const key = bucketKey(row);
      if (freshKeys.has(key)) continue;
      const zeroed: QueueBucket = {
        ...row,
        input_tokens: 0,
        output_tokens: 0,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        reasoning_output_tokens: 0,
        total_tokens: 0,
        conversation_count: 0,
      };
      const prev = existingMap.get(key);
      if (!prev || bucketChanged(prev, zeroed)) {
        toAppend.push(zeroed);
        existingMap.set(key, zeroed);
      }
    }
  }

  if (toAppend.length > 0) {
    await commitUsageBatch(dataDir, toAppend, cursors);
  } else if (!shared) {
    await saveCursors(dataDir, cursors);
  }
  await setLastSyncAt(dataDir, config);

  return {
    source: 'autoclaw',
    eventsParsed: result.eventsParsed,
    filesProcessed: result.filesProcessed,
    bucketsWritten: toAppend.length,
    writtenBuckets: toAppend,
  };
}

export async function syncHermes(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'hermes', parseHermesIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncZcode(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'zcode', async (cursors, since) => {
    const first = !hasCursorState(cursors.zcode?.messages);
    const parsed = await parseZcodeIncremental(cursors, since);
    const slot = parsed.cursors.zcode;
    if (!slot || parsed.result.skipped) return parsed;
    // The old 50k index cannot identify missing hours. Keep those totals until
    // their first new absolute reading, even after a partial database restore.
    const rescan = parsed.result.fullRescan || (first && parsed.result.filesProcessed > 0);
    if (!rescan && !slot.deferredBuckets?.length) return parsed;
    const deferred = new Set(rescan
      ? (await loadBucketsForRange(dataDir, since)).filter(row => row.source === 'zcode' && row.collector === 'zcode' && row.total_tokens > 0).map(bucketKey)
      : slot.deferredBuckets);
    for (const row of parsed.result.buckets) {
      if (deferred.delete(bucketKey(row))) row.snapshot = { basis: 'zcode-rescan' };
    }
    if (deferred.size) slot.deferredBuckets = [...deferred];
    else delete slot.deferredBuckets;
    return parsed;
  }, { sharedCursors: opts?.sharedCursors });
}

export async function syncDsh(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'dsh', parseDshIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncKinetaios(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'kinetaios', parseKinetaiosIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncPi(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'pi', parsePiIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncKimi(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'kimi', parseKimiIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncRoocode(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'roocode', parseRoocodeIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncDroid(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'droid', parseDroidIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncKiro(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'kiro', parseKiroIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncCline(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'cline', parseClineIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncAmp(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'amp', parseAmpIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncQwen(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'qwen', parseQwenIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncCodebuddy(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'codebuddy', parseCodebuddyIncremental, { sharedCursors: opts?.sharedCursors });
}

function workbuddyUnknownRowsNeedMigration(
  rows: QueueBucket[],
  collectSince: string,
): boolean {
  const sinceMs = new Date(collectSince).getTime();
  return rows.some(
    (row) =>
      row.source === 'workbuddy' &&
      row.project === 'unknown' &&
      row.total_tokens > 0 &&
      new Date(row.hour_start).getTime() >= sinceMs,
  );
}

/**
 * WorkBuddy sync carries a one-shot migration when the local queue still has
 * legacy `unknown` project rows. Users who already picked up cwd attribution
 * without stale unknown rows skip the rescan; everyone else gets the marker so
 * we do not re-check every round.
 */
export async function syncWorkbuddy(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  const collectSince = resolveLocalCollectSince(config);
  const shared = opts?.sharedCursors;
  let cursors = shared ?? (await loadCursors(dataDir));
  const statefulBefore = statefulCursorSlots(cursors);
  const wbExt = cursors as CursorsFile & {
    workbuddy?: { cwdProjects?: boolean };
  };
  let cursorMarkerJustSet = false;
  let fullRescan = false;
  if (wbExt.workbuddy?.cwdProjects !== true) {
    const existingRows = await loadRecentBuckets(dataDir, collectSince);
    fullRescan = workbuddyUnknownRowsNeedMigration(existingRows, collectSince);
    if (!fullRescan) {
      if (!wbExt.workbuddy) {
        wbExt.workbuddy = {
          seenIds: [],
          fileOffsets: {},
          sqliteSessions: {},
          detailedSessions: {},
        };
      }
      wbExt.workbuddy.cwdProjects = true;
      cursorMarkerJustSet = true;
    }
  }

  const { result, cursors: nextCursors } = await parseWorkbuddyIncremental(cursors, collectSince, {
    fullRescan,
  });
  cursors = nextCursors;

  if (result.skipped) {
    if (!shared) await saveCursors(dataDir, cursors);
    return {
      source: 'workbuddy',
      eventsParsed: result.eventsParsed,
      filesProcessed: result.filesProcessed,
      bucketsWritten: 0,
      writtenBuckets: [],
      skipped: true,
      error: result.error,
    };
  }

  if (result.buckets.length === 0) {
    if (!shared) await saveCursors(dataDir, cursors);
    await setLastSyncAt(dataDir, config);
    return {
      source: 'workbuddy',
      eventsParsed: result.eventsParsed,
      filesProcessed: result.filesProcessed,
      bucketsWritten: 0,
      writtenBuckets: [],
    };
  }

  const touchedMonths = Array.from(
    new Set(result.buckets.map((bucket) => monthFromHourStart(bucket.hour_start))),
  );
  const existing = await loadBucketsForRange(dataDir, collectSince, touchedMonths);
  const existingMap = new Map(existing.map((r) => [bucketKey(r), r]));

  const snapshot = result.fullRescan === true || parsedFullRescan(statefulBefore, cursors);

  const toAppend: QueueBucket[] = [];
  const working = new Map(existingMap);
  for (const delta of result.buckets) {
    const key = bucketKey(delta);
    const prev = working.get(key);
    working.set(key, snapshot ? delta : prev ? mergeBuckets(prev, delta) : delta);
  }
  const touched = new Set(result.buckets.map((bucket) => unknownAlignGroupKey(bucket)));
  const candidates = Array.from(working.values()).filter(
    (row) => row.source === 'workbuddy' && touched.has(unknownAlignGroupKey(row)),
  );
  const aligned = alignUnknownIntoDominant(candidates, {
    retractUnknown: true,
    contextBuckets: Array.from(working.values()),
  });
  for (const bucket of aligned) {
    const key = bucketKey(bucket);
    const prev = existingMap.get(key);
    if (!prev || bucketChanged(prev, bucket)) {
      toAppend.push(bucket);
      existingMap.set(key, bucket);
    }
  }

  // Retract pre-migration rows: the full rescan re-derives those events with
  // real projects, so the old 'unknown'-project keys must not keep counting.
  if (result.fullRescan === true) {
    const freshKeys = new Set(result.buckets.map((bucket) => bucketKey(bucket)));
    for (const row of existing) {
      if (row.source !== 'workbuddy' || row.project !== 'unknown') continue;
      const key = bucketKey(row);
      if (freshKeys.has(key)) continue;
      const zeroed: QueueBucket = {
        ...row,
        input_tokens: 0,
        output_tokens: 0,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        reasoning_output_tokens: 0,
        total_tokens: 0,
        conversation_count: 0,
      };
      const prev = existingMap.get(key);
      if (!prev || bucketChanged(prev, zeroed)) {
        toAppend.push(zeroed);
        existingMap.set(key, zeroed);
      }
    }
  }

  if (toAppend.length > 0) {
    await commitUsageBatch(dataDir, toAppend, cursors);
  } else if (!shared || cursorMarkerJustSet) {
    await saveCursors(dataDir, cursors);
  }
  await setLastSyncAt(dataDir, config);

  return {
    source: 'workbuddy',
    eventsParsed: result.eventsParsed,
    filesProcessed: result.filesProcessed,
    bucketsWritten: toAppend.length,
    writtenBuckets: toAppend,
  };
}

export async function syncGrok(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'grok', parseGrokBuildIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncMimo(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'mimo', parseMimoIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncEveryCode(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'every-code', parseEveryCodeIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncOmp(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'omp', parseOmpIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncKiloCli(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'kilo-cli', parseKiloCliIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncKilocode(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'kilocode', parseKilocodeIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncGoose(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'goose', parseGooseIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncZed(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'zed', parseZedIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncWarp(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'warp', parseWarpIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncQwenwork(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'qwenwork', parseQwenworkIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncWpsComate(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'wps-comate', parseWpsComateIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncCommandCode(dataDir: string, config: TudConfig, opts?: SyncSourceOptions): Promise<SyncResult> {
  return syncSourceBuckets(dataDir, config, 'command-code', parseCommandCodeIncremental, { sharedCursors: opts?.sharedCursors });
}

export async function syncCursor(
  dataDir: string,
  config: TudConfig,
  opts?: SyncSourceOptions,
): Promise<SyncResult> {
  const collectSince = resolveLocalCollectSince(config);
  const shared = opts?.sharedCursors;
  let cursors = shared ?? (await loadCursors(dataDir));
  const { result, cursors: nextCursors } = await parseCursorIncremental(cursors, collectSince, {
    minFetchIntervalMs: opts?.cursorMinFetchIntervalMs,
  });
  cursors = nextCursors;

  if (result.skipped) {
    if (!shared) await saveCursors(dataDir, cursors);
    return {
      source: 'cursor',
      eventsParsed: result.eventsParsed,
      filesProcessed: result.filesProcessed,
      bucketsWritten: 0,
      writtenBuckets: [],
      skipReason: result.skipReason,
      skipped: true,
      error: result.error,
    };
  }

  if (result.buckets.length === 0) {
    if (!shared) await saveCursors(dataDir, cursors);
    await setLastSyncAt(dataDir, config);
    return {
      source: 'cursor',
      eventsParsed: result.eventsParsed,
      filesProcessed: result.filesProcessed,
      bucketsWritten: 0,
      writtenBuckets: [],
    };
  }

  const touchedMonths = Array.from(
    new Set(result.buckets.map((bucket) => monthFromHourStart(bucket.hour_start))),
  );
  const existing = await loadBucketsForRange(dataDir, collectSince, touchedMonths);
  const existingMap = new Map(existing.map((r) => [bucketKey(r), r]));
  const newKeys = new Set(result.buckets.map((b) => bucketKey(b)));

  let earliestBucket: string | null = null;
  for (const bucket of result.buckets) {
    if (!earliestBucket || bucket.hour_start < earliestBucket) earliestBucket = bucket.hour_start;
  }

  const toAppend: QueueBucket[] = [];
  for (const bucket of result.buckets) {
    const key = bucketKey(bucket);
    const prev = existingMap.get(key);
    if (!prev || bucketChanged(prev, bucket)) {
      toAppend.push(bucket);
      existingMap.set(key, bucket);
    }
  }

  if (earliestBucket) {
    for (const row of existing) {
      if (row.source !== 'cursor') continue;
      if (row.hour_start < earliestBucket) continue;
      const key = bucketKey(row);
      if (newKeys.has(key)) continue;
      const zeroed: QueueBucket = { ...zeroBucket(row), snapshot: { basis: 'cursor-export' } };
      const prev = existingMap.get(key);
      if (!prev || bucketChanged(prev, zeroed)) {
        toAppend.push(zeroed);
        existingMap.set(key, zeroed);
      }
    }
  }

  if (toAppend.length > 0) {
    await commitUsageBatch(dataDir, toAppend, cursors);
  } else if (!shared) {
    await saveCursors(dataDir, cursors);
  }
  await setLastSyncAt(dataDir, config);

  return {
    source: 'cursor',
    eventsParsed: result.eventsParsed,
    filesProcessed: result.filesProcessed,
    bucketsWritten: toAppend.length,
    writtenBuckets: toAppend,
  };
}

/** Merge buckets written across sources in one sync pass (last wins per queue key). */
export function collectWrittenBuckets(results: SyncResult[]): QueueBucket[] {
  const map = new Map<string, QueueBucket>();
  for (const r of results) {
    for (const bucket of r.writtenBuckets) {
      map.set(bucketKey(bucket), bucket);
    }
  }
  return Array.from(map.values());
}

async function syncTokenSource(
  dataDir: string,
  config: TudConfig,
  source: string,
  opts?: SyncSourceOptions,
): Promise<SyncResult> {
  const id = resolveDirectSyncSource(source);
  if (id === undefined) {
    return {
      source,
      eventsParsed: 0,
      filesProcessed: 0,
      bucketsWritten: 0,
      writtenBuckets: [],
      skipped: true,
      error: `unknown source: ${source}`,
    };
  }
  switch (id) {
    case 'claude':
      return syncClaude(dataDir, config, opts);
    case 'codex':
      return syncCodex(dataDir, config, opts);
    case 'minimax-code':
      return syncSourceBuckets(dataDir, config, 'minimax-code', parseMiniMaxCodeIncremental, { sharedCursors: opts?.sharedCursors });
    case 'cursor':
      return syncCursor(dataDir, config, opts);
    case 'qoder':
      return syncQoder(dataDir, config, opts);
    case 'trae':
      return syncTrae(dataDir, config, opts);
    case 'gemini':
      return syncGemini(dataDir, config, opts);
    case 'opencode':
      return syncOpencode(dataDir, config, opts);
    case 'copilot':
      return syncCopilot(dataDir, config, opts);
    case 'muse':
      return syncSourceBuckets(dataDir, config, 'muse', parseMuseIncremental, { sharedCursors: opts?.sharedCursors });
    case 'antigravity':
      return syncAntigravity(dataDir, config, opts);
    case 'openclaw':
      return syncOpenclaw(dataDir, config, opts);
    case 'autoclaw':
      return syncAutoclaw(dataDir, config, opts);
    case 'hermes':
      return syncHermes(dataDir, config, opts);
    case 'zcode':
      return syncZcode(dataDir, config, opts);
    case 'dsh':
      return syncDsh(dataDir, config, opts);
    case 'kinetaios':
      return syncKinetaios(dataDir, config, opts);
    case 'pi':
      return syncPi(dataDir, config, opts);
    case 'kimi':
      return syncKimi(dataDir, config, opts);
    case 'roocode':
      return syncRoocode(dataDir, config, opts);
    case 'droid':
      return syncDroid(dataDir, config, opts);
    case 'kiro':
      return syncKiro(dataDir, config, opts);
    case 'cline':
      return syncCline(dataDir, config, opts);
    case 'amp':
      return syncAmp(dataDir, config, opts);
    case 'qwen':
      return syncQwen(dataDir, config, opts);
    case 'codebuddy':
      return syncCodebuddy(dataDir, config, opts);
    case 'workbuddy':
      return syncWorkbuddy(dataDir, config, opts);
    case 'grok':
      return syncGrok(dataDir, config, opts);
    case 'mimo':
      return syncMimo(dataDir, config, opts);
    case 'every-code':
      return syncEveryCode(dataDir, config, opts);
    case 'omp':
      return syncOmp(dataDir, config, opts);
    case 'kilo-cli':
      return syncKiloCli(dataDir, config, opts);
    case 'kilocode':
      return syncKilocode(dataDir, config, opts);
    case 'goose':
      return syncGoose(dataDir, config, opts);
    case 'zed':
      return syncZed(dataDir, config, opts);
    case 'warp':
      return syncWarp(dataDir, config, opts);
    case 'qwenwork':
      return syncQwenwork(dataDir, config, opts);
    case 'deveco':
      return syncDeveco(dataDir, config, opts);
    case 'codearts-agent':
      return syncCodeartsAgent(dataDir, config, opts);
    case 'pi-desktop':
      return syncPiDesktop(dataDir, config, opts);
    case 'command-code':
      return syncCommandCode(dataDir, config, opts);
    case 'wps-comate':
      return syncWpsComate(dataDir, config, opts);
  }
}

async function syncOneSource(dataDir: string, config: TudConfig, source: string, opts?: SyncSourceOptions): Promise<SyncResult> {
  const result = await syncTokenSource(dataDir, config, source, opts);
  try {
    const sessionsChanged = await syncSessionSource(dataDir, source);
    return sessionsChanged ? { ...result, sessionsChanged } : result;
  } catch (error) {
    return { ...result, sessionError: error instanceof Error ? error.message : String(error) };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fast path: sync one or all sources back-to-back (manual / hook).
 */
export async function syncAll(
  dataDir: string,
  config: TudConfig,
  source?: string,
): Promise<SyncResult[]> {
  return withDataTransaction(dataDir, () => syncAllUnlocked(dataDir, config, source));
}
async function syncAllUnlocked(dataDir: string, config: TudConfig, source?: string): Promise<SyncResult[]> {
  // CLI / local API validate and normalize before calling in; treat `all`
  // as a full sweep here too so no direct caller can hit the
  // unknown-source branch with it.
  const filter = source === 'all' ? undefined : source;
  if (filter) {
    if (filter === 'omp' && ompAgentDirCollidesWithPi()) {
      return [];
    }
    try { return [await syncOneSource(dataDir, config, filter)]; }
    catch (error) { resetCursorsCache(dataDir); throw error; }
  }

  // One cursors.json load/save per round instead of per channel.
  const logPath = syncLogPath(dataDir);
  const sharedCursors = await measureCpuPhase(logPath, 'load_cursors', {}, () =>
    loadCursors(dataDir),
  );
  const results: SyncResult[] = [];
  try {
    for (const id of SYNC_SOURCE_IDS) {
      if (id === 'omp' && ompAgentDirCollidesWithPi()) continue;
      results.push(
        await measureCpuPhase(logPath, 'source', { source: id }, () =>
          syncOneSource(dataDir, config, id, { sharedCursors }),
        ),
      );
    }
  } catch (error) {
    resetCursorsCache(dataDir);
    throw error;
  }
  if (syncMutatedCursors(results)) {
    await measureCpuPhase(logPath, 'save_cursors', {}, () =>
      saveCursors(dataDir, sharedCursors),
    );
  }
  return results;
}

export interface SyncStaggeredOptions {
  /** Delay between channels (default SYNC_SOURCE_GAP_MS). */
  gapMs?: number;
  /** Called after each channel so UI can apply deltas without waiting for the round. */
  onSourceDone?: (result: SyncResult) => void | Promise<void>;
}

/**
 * Background poll path: one channel at a time.
 * Missing installs are skipped without sleeping; pause `gapMs` only after a
 * source that actually ran. Caller schedules the next round after
 * POLL_INTERVAL_MS once this resolves.
 */
export async function syncAllStaggered(
  dataDir: string,
  config: TudConfig,
  options: SyncStaggeredOptions = {},
): Promise<SyncResult[]> {
  return withDataTransaction(dataDir, () => syncAllStaggeredUnlocked(dataDir, config, options));
}
async function syncAllStaggeredUnlocked(dataDir: string, config: TudConfig, options: SyncStaggeredOptions): Promise<SyncResult[]> {
  const gapMs = options.gapMs ?? SYNC_SOURCE_GAP_MS;
  const results: SyncResult[] = [];
  const logPath = syncLogPath(dataDir);

  // One cursors.json load/save per round instead of per channel. Background
  // polls also throttle the cursor channel's remote fetch.
  const sharedCursors = await measureCpuPhase(logPath, 'load_cursors', {}, () =>
    loadCursors(dataDir),
  );
  const sourceOpts: SyncSourceOptions = {
    sharedCursors,
    cursorMinFetchIntervalMs: CURSOR_POLL_MIN_FETCH_INTERVAL_MS,
  };

  try {
    for (let i = 0; i < SYNC_SOURCE_IDS.length; i++) {
      const id = SYNC_SOURCE_IDS[i]!;
      let result: SyncResult;

      if (id === 'omp' && ompAgentDirCollidesWithPi()) {
        result = {
          source: id,
          eventsParsed: 0,
          filesProcessed: 0,
          bucketsWritten: 0,
          writtenBuckets: [],
          skipped: true,
          skipReason: 'duplicate',
          error: 'omp collides with pi sessions dir',
        };
      } else if (!isSyncSourcePresent(id)) {
        result = {
          source: id,
          eventsParsed: 0,
          filesProcessed: 0,
          bucketsWritten: 0,
          writtenBuckets: [],
          skipped: true,
          skipReason: 'absent',
          error: 'not installed / no local data',
        };
      } else {
        result = await measureCpuPhase(
          logPath,
          'source',
          { source: id },
          () => syncOneSource(dataDir, config, id, sourceOpts),
        );
      }

      results.push(result);
      await options.onSourceDone?.(result);

      // Missing installs are skipped in microseconds; don't burn 1s per
      // absent channel. Only pause after a source that actually ran.
      if (!result.skipped && i < SYNC_SOURCE_IDS.length - 1) {
        await sleep(gapMs);
      }
    }
  } catch (error) {
    resetCursorsCache(dataDir);
    throw error;
  }
  if (syncMutatedCursors(results)) {
    await measureCpuPhase(logPath, 'save_cursors', {}, () =>
      saveCursors(dataDir, sharedCursors),
    );
  }

  return results;
}

export function countClaudeRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'claude').length;
}

export function countCodexRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'codex').length;
}

export function countCursorRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'cursor').length;
}

export function countQoderRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'qoder').length;
}

export function countTraeRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'trae').length;
}

export function countGeminiRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'gemini').length;
}

export function countOpencodeRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'opencode').length;
}

export function countCopilotRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'copilot').length;
}

export function countAntigravityRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'antigravity').length;
}

export function countOpenclawRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'openclaw').length;
}

export function countAutoclawRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'autoclaw').length;
}

export function countHermesRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'hermes').length;
}

export function countZcodeRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'zcode').length;
}

export function countDshRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'dsh').length;
}

export function countKinetaiosRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'kinetaios').length;
}

export function countPiRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'pi').length;
}

export function countKimiRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'kimi').length;
}

export function countRoocodeRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'roocode').length;
}

export function countDroidRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'droid').length;
}

export function countKiroRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'kiro').length;
}

export function countClineRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'cline').length;
}

export function countAmpRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'amp').length;
}

export function countQwenRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'qwen').length;
}

export function countCodebuddyRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'codebuddy').length;
}

export function countWorkbuddyRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'workbuddy').length;
}

export function countGrokRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'grok').length;
}

export function countMimoRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'mimo').length;
}

export function countEveryCodeRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'every-code').length;
}

export function countOmpRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'omp').length;
}

export function countKiloCliRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'kilo-cli').length;
}

export function countKilocodeRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'kilocode').length;
}

export function countGooseRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'goose').length;
}

export function countZedRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'zed').length;
}

export function countWarpRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'warp').length;
}

export function countWpsComateRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'wps-comate').length;
}

export function countDevecoRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'deveco').length;
}

export function countCodeartsAgentRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'codearts-agent').length;
}

export function countPiDesktopRows(rows: QueueBucket[]): number {
  return rows.filter((r) => r.source === 'pi-desktop').length;
}
