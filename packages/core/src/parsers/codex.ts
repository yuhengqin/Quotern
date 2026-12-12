import { inheritedPrefix, replayKey } from './codex-replay.js';
import { localEvidence, validUsageFields } from '../local-metrics.js';
import { createHash } from 'node:crypto';
import { isUsageRef, serviceTierFromEvent, type RequestPricingFact } from '../pricing/request-pricing.js';
import { accountReference, usageSessionReference } from '../account-reference.js';
import { type Stats } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import type {
  CodexFileCursor,
  CodexSessionFileMeta,
  CursorsFile,
  QueueBucket,
  TokenTotals,
} from '../types.js';
import { codexSessionsDirs } from '../paths.js';
import { resolveProjectName } from '../project-name.js';
import { toUtcHalfHourStart } from '../queue/keys.js';
import { createCodexLineReader, findCodexLogFiles, logicalCodexPath } from './codex-log-reader.js';
import { allocateLedgerCoverage, compactionLifetime, emptyCompactionState, sameUsage, settleCompaction, uncoveredUsage } from './codex-compaction.js';
import type { PendingCompaction } from './codex-compaction.js';
import {
  modelFromRolloutEvent,
  readModel,
} from './rollout-model.js';
import {
  accumulateBucket,
  bucketsFromState,
  computeTotalTokens,
  findJsonlFiles,
  type BucketAccumulator,
} from './shared.js';
import {
  applyCodexLedger, loadCodexLedgerThreads,
  codexLedgerDbPaths,
  type CodexRolloutScan, type LedgerGap,
} from './codex-ledger.js';

interface SessionMeta {
  id?: string;
  creator_account_id?: string;
  forked_from_id?: string | null;
  cwd?: string;
  git?: { repository_url?: string };
}

interface TokenUsage {
  input_tokens?: number;
  output_tokens?: number;
  cached_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_write_input_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

function normalizeCacheWriteAlias(usage: TokenUsage | undefined): TokenUsage | undefined {
  // Codex includes cache writes in gross input; keep the normalized buckets disjoint.
  return usage && usage.cache_creation_input_tokens == null && usage.cache_write_input_tokens != null
    ? {
        ...usage,
        input_tokens: Math.max(0, (usage.input_tokens ?? 0) - Math.max(0, usage.cache_write_input_tokens)),
        cache_creation_input_tokens: usage.cache_write_input_tokens,
      }
    : usage;
}

function extractProject(meta: SessionMeta): string {
  const url = meta.git?.repository_url;
  if (url) {
    const match = url.match(/([^/]+\/[^/]+?)(?:\.git)?$/);
    if (match) return match[1]!;
  }
  if (meta.cwd) {
    return resolveProjectName(meta.cwd);
  }
  return 'unknown';
}

function extractTokenCount(obj: Record<string, unknown>): { info: Record<string, unknown> | null; timestamp: string | null } | null {
  const payload = obj.payload as Record<string, unknown> | undefined;
  if (!payload) return null;
  if (payload.type === 'token_count') {
    const info = payload.info;
    return {
      info: info && typeof info === 'object' ? (info as Record<string, unknown>) : null,
      timestamp: (obj.timestamp as string) ?? null,
    };
  }
  const msg = payload.msg as Record<string, unknown> | undefined;
  if (msg?.type === 'token_count') {
    const info = msg.info;
    return {
      info: info && typeof info === 'object' ? (info as Record<string, unknown>) : null,
      timestamp: (obj.timestamp as string) ?? null,
    };
  }
  return null;
}

export function normalizeCodexUsage(u: TokenUsage): TokenTotals | null {
  const cached = Math.max(0, u.cached_input_tokens ?? u.cache_read_input_tokens ?? 0);
  const reasoning = Math.max(0, u.reasoning_output_tokens ?? 0);
  const input = Math.max(0, (u.input_tokens ?? 0) - cached);
  const output = Math.max(0, (u.output_tokens ?? 0) - reasoning);
  const cacheCreation = Math.max(0, u.cache_creation_input_tokens ?? 0);
  const totals = {
    input_tokens: input,
    output_tokens: output,
    cached_input_tokens: cached,
    cache_creation_input_tokens: cacheCreation,
    reasoning_output_tokens: reasoning,
  };
  const total = computeTotalTokens(totals);
  if (total === 0) return null;
  return { ...totals, total_tokens: total, conversation_count: 1, token_quality: 'recorded' };
}

function pickDelta(
  lastUsage: TokenUsage | undefined,
  totalUsage: TokenUsage | undefined,
  prevTotals: TokenUsage | undefined,
): TokenUsage | null {
  if (lastUsage && Object.keys(lastUsage).length > 0) return lastUsage;
  if (totalUsage && prevTotals) {
    const delta: TokenUsage = {};
    for (const k of [
      'input_tokens',
      'cached_input_tokens',
      'cache_read_input_tokens',
      'cache_creation_input_tokens',
      'output_tokens',
      'reasoning_output_tokens',
      'total_tokens',
    ] as const) {
      const a = Number(totalUsage[k]);
      const b = Number(prevTotals[k]);
      if (Number.isFinite(a) && Number.isFinite(b)) delta[k] = Math.max(0, a - b);
    }
    return delta;
  }
  if (totalUsage && Object.keys(totalUsage).length > 0) return totalUsage;
  return null;
}

async function indexSessionFile(filePath: string): Promise<{
  sessionId: string | null;
  forkedFromId: string | null;
  sessionProject: string;
  tokenCountRecords: number;
}> {
  let sessionId: string | null = null;
  let forkedFromId: string | null = null;
  let sessionProject = 'unknown';
  let tokenCountRecords = 0;

  const rl = createCodexLineReader(filePath, 0);

  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (obj.type === 'session_meta') {
        const meta = obj.payload as SessionMeta;
        sessionId = meta.id ?? sessionId;
        forkedFromId = meta.forked_from_id ?? null;
        sessionProject = extractProject(meta);
      } else if (extractTokenCount(obj)?.info) {
        tokenCountRecords += 1;
      }
    } catch {
      continue;
    }
  }

  return { sessionId, forkedFromId, sessionProject, tokenCountRecords };
}

export async function listCodexRolloutFiles(): Promise<string[]> {
  const nested = await Promise.all(codexSessionsDirs().map((dir) => findJsonlFiles(dir)));
  return [...new Set(nested.flat())].sort();
}

function stepTokenCountHash(prevHash: string, line: string): string {
  return createHash('sha256').update(prevHash).update('\0').update(line).digest('hex');
}

async function prefixMatchesCountedHash(
  filePath: string,
  expectedCount: number,
  expectedHash: string,
): Promise<boolean> {
  if (expectedCount <= 0) return false;
  let seen = 0;
  let hash = '';
  const reader = createCodexLineReader(filePath, 0);
  for await (const line of reader) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!extractTokenCount(obj)?.info) continue;
    hash = stepTokenCountHash(hash, trimmed);
    seen += 1;
    if (seen >= expectedCount) break;
  }
  return seen === expectedCount && hash === expectedHash;
}

function findMovedCodexCursor(
  files: Record<string, CodexFileCursor>,
  logicalPath: string,
  sessionId: string | null | undefined,
  currentLogicalPaths: ReadonlySet<string>,
): { key: string; cursor: CodexFileCursor } | undefined {
  const targetName = basename(logicalPath);
  const candidates = Object.entries(files).filter(([oldPath, cursor]) =>
    oldPath !== logicalPath
    && !currentLogicalPaths.has(oldPath)
    && basename(oldPath) === targetName
    && (!sessionId || !cursor.meta?.sessionId || cursor.meta.sessionId === sessionId),
  );
  if (candidates.length !== 1) return undefined;
  return { key: candidates[0]![0], cursor: candidates[0]![1]! };
}

export interface ParseCodexResult {
  fullRescan?: boolean;
  ledgerReversals?: QueueBucket[];
  error?: string;
  buckets: QueueBucket[];
  eventsParsed: number;
  filesProcessed: number;
}

export async function parseCodexIncremental(
  cursors: CursorsFile,
  statsSince: string,
): Promise<{ result: ParseCodexResult; cursors: CursorsFile }> {
  // Session text export keeps its plain-only discovery; metering handles both encodings.
  const files = await findCodexLogFiles(codexSessionsDirs());
  const sinceMs = new Date(statsSince).getTime();

  // A failed decode must not publish a partially advanced cursor.
  const originalCursors = cursors;
  cursors = { ...cursors, codex: cursors.codex ? structuredClone(cursors.codex) : undefined };

  if (!cursors.codex) {
    cursors.codex = { files: {}, sessionIndex: {}, seenHashes: [] };
  }
  const codexCursor = cursors.codex;
  const upgrading = codexCursor.meteringVersion !== 2;
  if (!codexCursor.sessionIndex) codexCursor.sessionIndex = {};
  if (!codexCursor.files) codexCursor.files = {};
  const seenHashes = new Set(codexCursor.seenHashes ?? []);
  const compactions = codexCursor.compactions ?? emptyCompactionState();
  const bucketState: BucketAccumulator = new Map();
  const ledgerReversals: QueueBucket[] = [];
  const gaps: Record<string, LedgerGap[]> = codexCursor.ledgerGaps ?? {};
  const rebuilding = codexCursor.ledgerRescan === true;
  delete codexCursor.ledgerRescan;
  // Detect a ledger reset before any late detail can consume old credit.
  // Reuse this read for final reconciliation, including WAL-only updates.
  let loaded: ReturnType<typeof loadCodexLedgerThreads> | undefined;
  function prepareCredits(session: string) {
    if (loaded || !Object.hasOwn(gaps, session)) return;
    loaded = loadCodexLedgerThreads({ dbMtimes: codexCursor.dbMtimes ??= {} });
    if (loaded.error) throw new Error(loaded.error);
    const readings = new Map(loaded.threads.map(t => [t.id, t.tokensUsed]));
    for (const [id, items] of Object.entries(gaps)) {
      gaps[id] = items.filter(({ threadId }) => {
        const now = readings.get(threadId);
        return !now || now >= (codexCursor.ledgerReadings?.[threadId] ?? 0);
      });
      if (!gaps[id]!.length) delete gaps[id];
    }
  }

  function retract(session: string | null, tokens: number, cumulative: number, timestamp: string): number {
    if (!session || !Object.hasOwn(gaps, session)) return 0;
    const items = gaps[session]!;
    let removed = 0;
    for (const { row, timestampMs, threadId, endTokens } of items) {
      const end = endTokens ?? codexCursor.ledgerTotals?.[threadId]?.tokens ?? 0;
      const overlap = cumulative > 0
        ? Math.min(end, cumulative) - Math.max(end - row.total_tokens, cumulative - tokens)
        : Date.parse(timestamp) <= timestampMs ? tokens : 0;
      const amount = Math.min(tokens - removed, overlap, row.total_tokens);
      if (amount <= 0) continue;
      row.input_tokens -= amount;
      row.total_tokens -= amount;
      ledgerReversals.push({ ...row, input_tokens: amount, total_tokens: amount,
        conversation_count: row.total_tokens ? 0 : row.conversation_count });
      removed += amount;
    }
    gaps[session] = items.filter(item => item.row.total_tokens > 0);
    if (!gaps[session]!.length) delete gaps[session];
    return removed;
  }
  // Basenames already counted before this round. A file scanned now is not
  // "already counted" — that would seed away a same-round ledger tail.
  const priorRolloutNames = new Set(Object.keys(codexCursor.files).map((p) => basename(p)));
  const rolloutScans = new Map<string, CodexRolloutScan>();

  const fileMeta = new Map<string, CodexSessionFileMeta>();
  const fileStats = new Map<string, Stats>();
  const currentLogicalPaths = new Set(files.map((p) => logicalCodexPath(p)));

  for (const filePath of files) {
    const st = await stat(filePath).catch(() => null);
    if (!st?.isFile()) continue;
    fileStats.set(filePath, st);

    // Unchanged file (same inode, same size): reuse cached meta instead of
    // re-reading the whole session file every poll round.
    const logicalPath = logicalCodexPath(filePath);
    const prev = codexCursor.files[logicalPath]
      ?? findMovedCodexCursor(codexCursor.files, logicalPath, undefined, currentLogicalPaths)?.cursor;
    const cached = prev?.meta;
    const meta: CodexSessionFileMeta =
      cached && prev.inode === st.ino && cached.size === st.size && (!filePath.endsWith('.zst') || prev.mtimeMs === st.mtimeMs)
        ? cached
        : { ...(await indexSessionFile(filePath)), size: st.size };

    fileMeta.set(filePath, meta);
    // Keep the identity at the previous offset until the appended records have been consumed.
    if (meta.sessionId) {
      codexCursor.sessionIndex[meta.sessionId] = {
        tokenCount: meta.tokenCountRecords,
        forkedFrom: meta.forkedFromId,
      };
    }
  }

  const pathsBySession = new Map([...fileMeta].map(([path, m]) => [m.sessionId, path]));
  const replayKeys = new Map<string, string[]>();
  async function keys(path: string) {
    const cached = replayKeys.get(path);
    if (cached) return cached;
    const result: string[] = [];
    for await (const line of createCodexLineReader(path, 0)) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      const token = event && extractTokenCount(event);
      if (token?.info) result.push(replayKey(token.info, token.timestamp));
    }
    replayKeys.set(path, result);
    return result;
  }

  let eventsParsed = 0;
  let filesProcessed = 0;

  // Process parents before fork copies so the original request supplies attribution.
  const depth = (path: string): number => {
    let parent = fileMeta.get(path)?.forkedFromId;
    const visited = new Set<string>();
    while (parent && !visited.has(parent)) { visited.add(parent); parent = codexCursor.sessionIndex?.[parent]?.forkedFrom; }
    return visited.size;
  };
  files.sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));

  for (const filePath of files) {
    const st = fileStats.get(filePath);
    if (!st) continue;

    const meta = fileMeta.get(filePath);
    if (!meta) continue;

    const logicalPath = logicalCodexPath(filePath);
    const encoding = filePath.endsWith('.zst') ? 'zst' : 'jsonl';
    const matchedPrev = codexCursor.files[logicalPath]
      ? { key: logicalPath, cursor: codexCursor.files[logicalPath]! }
      : findMovedCodexCursor(codexCursor.files, logicalPath, meta.sessionId, currentLogicalPaths);
    const prev = matchedPrev?.cursor;
    const inode = st.ino;
    const sameInode = prev && prev.inode === inode && (prev.encoding ?? 'jsonl') === encoding;
    if (!upgrading && encoding === 'zst' && sameInode && prev.physicalSize === st.size && prev.mtimeMs === st.mtimeMs) continue;
    const truncated = sameInode && (upgrading || encoding === 'zst' || (prev.offset ?? 0) > st.size);
    const startOffset = sameInode && !truncated ? (prev.offset ?? 0) : 0;
    const plainTruncated = Boolean(sameInode && encoding === 'jsonl' && (prev?.offset ?? 0) > st.size);
    const candidatePrevCount =
      !upgrading &&
      startOffset === 0 &&
      prev &&
      (prev.tokenCountSeen ?? 0) > 0 &&
      !plainTruncated &&
      meta.tokenCountRecords >= (prev.tokenCountSeen ?? 0)
        ? (prev.tokenCountSeen ?? 0)
        : 0;
    // Re-reading from offset 0 happens after .jsonl -> .jsonl.zst compression or
    // archived_sessions relocation because inode/encoding changes; verify that the
    // prefix actually matches previously counted token_count lines so replacing an
    // anonymous same-path file never skips its events.
    let alreadyCountedRecords = 0;
    if (candidatePrevCount > 0) {
      if (prev?.countedHash) {
        alreadyCountedRecords = (await prefixMatchesCountedHash(filePath, candidatePrevCount, prev.countedHash))
          ? candidatePrevCount
          : 0;
      } else if (meta.sessionId != null && prev?.meta?.sessionId === meta.sessionId) {
        alreadyCountedRecords = candidatePrevCount;
      }
    }
    let tokenCountSeen = sameInode && !truncated ? (prev.tokenCountSeen ?? 0) : 0;
    let countedHash = sameInode && !truncated ? (prev?.countedHash ?? '') : '';
    let hasValidCountedHash = startOffset === 0 || tokenCountSeen === 0 || Boolean(countedHash);
    const prevTotalMap = new Map<string, TokenUsage>(
      sameInode && !truncated && prev?.prevTotal
        ? Object.entries(prev.prevTotal).map(([k, v]) => [k, v as TokenUsage])
        : [],
    );

    if (sameInode && !truncated && startOffset >= st.size) {
      prev.meta = meta;
      if (matchedPrev?.key === logicalPath && (prev?.tokenCountSeen ?? 0) > 0 && !prev?.countedHash) {
        const prefix = createCodexLineReader(filePath, 0);
        let prefixSeen = 0;
        let prefixHash = '';
        for await (const line of prefix) {
          if (prefix.nextOffset > startOffset) break;
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const event = JSON.parse(trimmed) as Record<string, unknown>;
            if (extractTokenCount(event)?.info) {
              prefixHash = stepTokenCountHash(prefixHash, trimmed);
              prefixSeen += 1;
            }
          } catch { /* malformed row */ }
        }
        if (prefixSeen === prev!.tokenCountSeen && prefixHash) {
          prev!.countedHash = prefixHash;
        }
      }
      continue;
    }

    if (meta.sessionId) prepareCredits(meta.sessionId);
    const scan: CodexRolloutScan = {
      emitted: 0,
      lifetime: null,
      observed: 0,
      sessionId: meta.sessionId,
    };
    rolloutScans.set(basename(logicalPath), scan);

    const parentPath = meta.forkedFromId && pathsBySession.get(meta.forkedFromId);
    const fixedPrefix = startOffset || alreadyCountedRecords ? prev?.inheritedRecords : undefined;
    const replayTokenCountToSkip = fixedPrefix ?? (parentPath
      ? inheritedPrefix(await keys(filePath), await keys(parentPath)) : 0);

    let lastUsageSnapshot =
      startOffset > 0 ? prev?.lastUsageSnapshot : undefined;

    let turnContextModel =
      sameInode && !truncated
        ? (readModel(prev?.lastModel) ?? 'unknown')
        : 'unknown';
    let serviceTier: RequestPricingFact['serviceTier'] = startOffset > 0 ? prev?.serviceTier : undefined;
    const needPrefixHash =
      sameInode && !truncated && startOffset > 0 && (prev?.tokenCountSeen ?? 0) > 0 && !prev?.countedHash;
    if (
      sameInode &&
      !truncated &&
      startOffset > 0 &&
      (!readModel(prev?.lastModel) || prev?.serviceTier === undefined || needPrefixHash)
    ) {
      const prefix = createCodexLineReader(filePath, 0);
      let prefixSeen = 0;
      let prefixHash = '';
      for await (const line of prefix) {
        if (prefix.nextOffset > startOffset) break;
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const event = JSON.parse(trimmed) as Record<string, unknown>;
          turnContextModel = modelFromRolloutEvent(event) ?? turnContextModel;
          serviceTier = serviceTierFromEvent(event, serviceTier);
          if (needPrefixHash && extractTokenCount(event)?.info) {
            prefixHash = stepTokenCountHash(prefixHash, trimmed);
            prefixSeen += 1;
          }
        } catch { /* malformed row */ }
      }
      serviceTier ??= 'unknown';
      if (needPrefixHash && prefixSeen === prev!.tokenCountSeen) {
        countedHash = prefixHash;
        hasValidCountedHash = true;
      }
    }
    let sessionUuid: string | null = startOffset > 0 ? prev?.meta?.sessionId ?? meta.sessionId : meta.sessionId;
    // The file index can contain a later session. Attribute only metadata already read at this offset.
    let sessionRef = startOffset > 0 && prev?.meta?.sessionId ? usageSessionReference('codex', prev.meta.sessionId) : undefined;
    let accountRef = startOffset > 0 && isUsageRef(prev?.accountRef) ? prev.accountRef : undefined;
    // On replay reconstruct response ordering from the file, rather than
    // applying the last response from the previous scan to older events.
    let latestUsageResponseId = startOffset > 0 && sessionUuid ? compactions.latest[sessionUuid] : undefined;
    let legacyOrdinaryLifetime: number | null = null;
    let legacyOrdinaryObserved = 0;

    const reader = createCodexLineReader(filePath, startOffset);
    const pendingEmissions: Array<{ pending: PendingCompaction; legacy: boolean }> = [];

    const emitCompaction = (id: string) => {
      const pending = settleCompaction(compactions, id, true);
      if (!pending) return;
      scan.observed += pending.usage.total_tokens;
      pendingEmissions.push({ pending, legacy: upgrading && reader.nextOffset <= (prev?.offset ?? 0) });
    };

    for await (const line of reader) {
      if (!line.trim()) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      serviceTier = serviceTierFromEvent(obj, serviceTier);

      if (obj.type === 'session_meta') {
        const payload = obj.payload as SessionMeta;
        if (typeof payload?.id === 'string' && payload.id.trim()) {
          if (payload.id !== sessionUuid) accountRef = undefined;
          sessionUuid = payload.id;
          sessionRef = usageSessionReference('codex', payload.id.trim());
        }
        if (typeof payload?.creator_account_id === 'string' && payload.creator_account_id.trim()) {
          accountRef = accountReference('openai', payload.creator_account_id.trim());
        }
      }

      if (obj.type === 'compacted' || obj.type === 'token_usage_record') {
        const payload = obj.payload as Record<string, unknown> | undefined;
        const id = readModel(obj.type === 'compacted' ? payload?.compaction_response_id : payload?.response_id);
        if (!id || !sessionUuid) continue;
        const settled = compactions.settled[id];
        if (settled) {
          if (!settled.sessions.includes(sessionUuid)) { settled.sessions.push(sessionUuid); if (settled.standalone) scan.observed += settled.tokens; }
          continue;
        }
        if (obj.type === 'compacted') {
          if (!compactions.markers.includes(id)) compactions.markers.push(id);
          emitCompaction(id);
        } else {
          const raw = normalizeCacheWriteAlias(payload?.usage as TokenUsage | undefined);
          const timestamp = typeof obj.timestamp === 'string' ? obj.timestamp : '';
          if (!raw || !Number.isFinite(Date.parse(timestamp))) continue;
          const delta = normalizeCodexUsage(raw);
          if (!delta || !Number.isFinite(delta.total_tokens)) continue;
          delta.pricing_requests = [{ ...delta, id: createHash('sha256').update(id).digest('hex'), timestamp,
            meterKind: 'compaction', ...(sessionRef ? { sessionRef } : {}), ...(accountRef ? { accountRef } : {}),
            requestInputTokens: delta.input_tokens + delta.cached_input_tokens + delta.cache_creation_input_tokens, serviceTier }];
          const validCache = validUsageFields([raw.input_tokens], [raw.cached_input_tokens, raw.cache_read_input_tokens, raw.cache_creation_input_tokens]);
          delta.local_metrics = localEvidence(1, true, validCache, validCache);
          compactions.latest[sessionUuid] = id;
          latestUsageResponseId = id;
          const threadUsage = normalizeCacheWriteAlias(payload?.thread_token_usage as TokenUsage | undefined);
          compactions.pending[id] ??= {
            sessionId: sessionUuid, model: readModel(payload?.model) ?? turnContextModel,
            project: meta.sessionProject, timestamp, usage: delta,
            threadUsage: threadUsage ? normalizeCodexUsage(threadUsage) : null,
          };
          if (compactions.markers.includes(id)) emitCompaction(id);
        }
        continue;
      }

      if (
        obj.type === 'turn_context' ||
        obj.type === 'thread_settings_applied' ||
        obj.type === 'world_state'
      ) {
        const model = modelFromRolloutEvent(obj);
        if (model) turnContextModel = model;
        continue;
      }

      const tokenEvent = extractTokenCount(obj);
      if (!tokenEvent?.info) continue;

      const info = tokenEvent.info;
      const lastUsage = normalizeCacheWriteAlias(info.last_token_usage as TokenUsage | undefined);
      const totalUsage = normalizeCacheWriteAlias(info.total_token_usage as TokenUsage | undefined);
      const modelKey = readModel(info.model) ?? turnContextModel;
      const prevTotals = normalizeCacheWriteAlias(prevTotalMap.get(modelKey));
      const rawUsage = pickDelta(lastUsage, totalUsage, prevTotals);
      const cumulative = Number(totalUsage?.total_tokens);
      if (Number.isFinite(cumulative) && cumulative > 0) {
        scan.lifetime = scan.lifetime == null ? cumulative : Math.max(scan.lifetime, cumulative);
        if (upgrading && prev && reader.nextOffset <= prev.offset) legacyOrdinaryLifetime = Math.max(legacyOrdinaryLifetime ?? 0, cumulative);
      }

      const isReplayedHistory = tokenCountSeen < replayTokenCountToSkip;
      tokenCountSeen += 1;
      if (hasValidCountedHash) countedHash = stepTokenCountHash(countedHash, line.trim());

      const snapshot = totalUsage
        ? [
            totalUsage.input_tokens,
            totalUsage.cached_input_tokens ??
              totalUsage.cache_read_input_tokens,
            totalUsage.cache_creation_input_tokens,
            totalUsage.output_tokens,
            totalUsage.reasoning_output_tokens,
            totalUsage.total_tokens,
          ]
            .map((value) => value ?? 0)
            .join('|') +
          ':' +
          modelKey
        : undefined;
      const repeated = snapshot !== undefined && snapshot === lastUsageSnapshot;
      if (isReplayedHistory || !rawUsage || repeated) {
        // Fork replay is the parent's usage. Count it as seen so the ledger
        // does not report it again, but do not emit it.
        if (isReplayedHistory && rawUsage) {
          if (totalUsage) prevTotalMap.set(modelKey, { ...totalUsage });
          lastUsageSnapshot = snapshot;
          const skipped = normalizeCodexUsage(rawUsage);
          if (skipped && !repeated) {
            scan.observed += skipped.total_tokens;
            if (tokenCountSeen > alreadyCountedRecords && tokenEvent.timestamp) {
              const amount = retract(sessionUuid, skipped.total_tokens, cumulative || (rebuilding ? scan.observed : 0), tokenEvent.timestamp);
              if (!rebuilding) scan.observed -= amount;
            }
          }
        }
        continue;
      }

      let delta = normalizeCodexUsage(rawUsage);
      if (!delta) continue;

      const ts = tokenEvent.timestamp;
      if (!ts) continue;
      const hourStart = toUtcHalfHourStart(ts);
      if (!hourStart) continue;

      // Defer cursor snapshots until a valid timestamp exists so incomplete
      // cumulative records do not swallow future deltas.
      if (totalUsage) prevTotalMap.set(modelKey, { ...totalUsage });
      lastUsageSnapshot = snapshot;
      scan.observed += delta.total_tokens;
      if (upgrading && prev && reader.nextOffset <= prev.offset) legacyOrdinaryObserved += delta.total_tokens;

      const latest = latestUsageResponseId;
      const pending = latest ? compactions.pending[latest] : undefined;
      if (latest && pending && (sameUsage(pending.usage, delta) || sameUsage(pending.threadUsage, totalUsage ? normalizeCodexUsage(totalUsage) : null))) {
        settleCompaction(compactions, latest, false);
        delta = uncoveredUsage(delta, pending.ledgerCoveredTokens ?? 0);
        if (!delta) continue;
      }

      if (new Date(hourStart).getTime() < sinceMs) continue;

      const dedupKey =
        sessionUuid && ts ? `${sessionUuid}:event:${tokenCountSeen}` : null;
      if (
        dedupKey &&
        (seenHashes.has(dedupKey) ||
          (startOffset === 0 && seenHashes.has(`${sessionUuid}:${ts}`)))
      )
        continue;
      if (dedupKey) seenHashes.add(dedupKey);
      if (upgrading && prev && reader.nextOffset <= prev.offset && (sameInode || prev.meta?.sessionId === meta.sessionId)) continue;
      if (!upgrading && startOffset === 0 && tokenCountSeen <= alreadyCountedRecords) continue;

      const identifiable =
        !!lastUsage && Object.keys(lastUsage).length > 0 && !!sessionUuid;
      const validCache =
        validUsageFields(
          [rawUsage.input_tokens],
          [
            rawUsage.cached_input_tokens,
            rawUsage.cache_read_input_tokens,
            rawUsage.cache_creation_input_tokens,
          ],
        ) &&
        (rawUsage.cached_input_tokens ??
          rawUsage.cache_read_input_tokens ??
          0) <= rawUsage.input_tokens!;
      if (delta.token_quality !== 'ledger') delta.local_metrics = localEvidence(
        identifiable ? 1 : 0,
        identifiable,
        validCache,
        validCache,
      );
      const model = readModel(info.model) ?? turnContextModel;
      if (delta.token_quality !== 'ledger') delta.pricing_requests = [{
        ...(sessionRef ? { sessionRef } : {}), ...(accountRef ? { accountRef } : {}),
        id: createHash('sha256').update(dedupKey ?? `${logicalPath}:${ts}:${tokenCountSeen}`).digest('hex'), timestamp: ts,
        input_tokens: delta.input_tokens, output_tokens: delta.output_tokens, cached_input_tokens: delta.cached_input_tokens,
        cache_creation_input_tokens: delta.cache_creation_input_tokens, reasoning_output_tokens: delta.reasoning_output_tokens,
        ...(identifiable ? { requestInputTokens: delta.input_tokens + delta.cached_input_tokens + delta.cache_creation_input_tokens } : {}), serviceTier,
      }];
      accumulateBucket(
        bucketState,
        'codex',
        model,
        meta.sessionProject,
        hourStart,
        delta,
        delta.token_quality === 'ledger' ? 'codex-ledger' : undefined,
      );
      // Replace provisional amounts in their original buckets. A later request
      // without cumulative evidence cannot be assumed to explain an older gap.
      const removed = retract(sessionUuid, delta.total_tokens, cumulative || (rebuilding ? scan.observed : 0), ts);
      if (!rebuilding) scan.observed -= removed;
      scan.emitted += delta.total_tokens - removed;
      eventsParsed += 1;
    }

    scan.sessionId = sessionUuid ?? scan.sessionId;
    const previousLifetime = Math.max(0, ...[...prevTotalMap.values()].map((usage) => Number(usage.total_tokens) || 0));
    if (previousLifetime > 0) scan.lifetime = Math.max(scan.lifetime ?? 0, previousLifetime);
    // An old ledger watermark may already include the newly recognized records.
    // Its excess over observed ordinary usage is overlap, not another charge.
    let legacyCredit = upgrading && sessionUuid && prev
      ? Math.max(0, (codexCursor.ledgerTotals?.[sessionUuid]?.tokens ?? 0) - (legacyOrdinaryLifetime ?? legacyOrdinaryObserved)) : 0;
    for (const { pending, legacy } of pendingEmissions) {
      const allocation = legacy ? Math.min(legacyCredit, pending.usage.total_tokens) : 0;
      legacyCredit -= allocation;
      const hour = toUtcHalfHourStart(pending.timestamp);
      if (!hour || new Date(hour).getTime() < sinceMs) continue;
      const delta = uncoveredUsage(pending.usage, Math.max(allocation, pending.ledgerCoveredTokens ?? 0));
      if (!delta) continue;
      accumulateBucket(bucketState, 'codex', pending.model, pending.project, hour, delta, delta.token_quality === 'ledger' ? 'codex-ledger' : undefined);
      scan.emitted += delta.total_tokens;
      eventsParsed++;
    }
    if (sessionUuid && scan.lifetime !== null) scan.lifetime += compactionLifetime(compactions, sessionUuid);

    if (rebuilding && sessionUuid && codexCursor.ledgerTotals?.[sessionUuid]) {
      // This scan re-emits the entire precise history, not a new increment.
      scan.lifetime ??= scan.observed;
      scan.emitted = 0;
    }

    const prevTotalSave: CodexFileCursor['prevTotal'] = {};
    for (const [k, v] of prevTotalMap.entries()) {
      prevTotalSave[k] = { ...v };
    }

    if (matchedPrev && matchedPrev.key !== logicalPath) {
      delete codexCursor.files[matchedPrev.key];
    }
    codexCursor.files[logicalPath] = {
      encoding,
      physicalSize: st.size,
      mtimeMs: st.mtimeMs,
      inode,
      offset: reader.nextOffset,
      tokenCountSeen,
      ...(meta.forkedFromId && replayTokenCountToSkip < tokenCountSeen ? { inheritedRecords: replayTokenCountToSkip } : {}),
      ...(hasValidCountedHash && countedHash ? { countedHash } : {}),
      lastUsageSnapshot,
      prevTotal: prevTotalSave,
      lastModel: turnContextModel,
      ...(accountRef ? { accountRef } : {}),
      ...(serviceTier !== undefined ? { serviceTier } : {}),
      meta,
    };
    filesProcessed += 1;
  }

  codexCursor.seenHashes = Array.from(seenHashes);
  codexCursor.meteringVersion = 2;
  if (Object.keys(compactions.pending).length || compactions.markers.length || Object.keys(compactions.settled).length) codexCursor.compactions = compactions;

  // No ledger file: leave the cursor untouched so existing JSONL syncs stay
  // byte-identical aside from the buckets they already produced.
  let ledgerError: string | undefined;
  if (codexLedgerDbPaths().length > 0) {
    if (!codexCursor.ledgerTotals) codexCursor.ledgerTotals = {};
    if (!codexCursor.dbMtimes) codexCursor.dbMtimes = {};
    if (!codexCursor.ledgerReadings) codexCursor.ledgerReadings = {};
    const ledger = applyCodexLedger({
      loaded,
      dbMtimes: codexCursor.dbMtimes,
      ledgerTotals: codexCursor.ledgerTotals,
      ledgerReadings: codexCursor.ledgerReadings,
      onReset: id => { delete gaps[id]; },
      onGap: (sessionId, gap, record) => {
        const remaining = allocateLedgerCoverage(compactions, sessionId, gap);
        if (!remaining) return;
        record.row.total_tokens = record.row.input_tokens = remaining;
        if (!Object.hasOwn(gaps, sessionId)) Object.defineProperty(gaps, sessionId, { value: [], enumerable: true, writable: true, configurable: true });
        gaps[sessionId]!.push(record);
      },
      priorRolloutNames,
      scans: rolloutScans,
      sinceMs,
      bucketState,
    });
    ledgerError = ledger.error;
    eventsParsed += ledger.eventsParsed;
    filesProcessed += ledger.filesProcessed;
  }

  const buckets = bucketsFromState(bucketState, 'codex');
  if (Object.keys(gaps).length) codexCursor.ledgerGaps = gaps;
  else delete codexCursor.ledgerGaps;
  originalCursors.codex = codexCursor;
  return {
    result: { buckets, eventsParsed, filesProcessed, ...(rebuilding ? { fullRescan: true } : {}), ...(ledgerError ? { error: ledgerError } : {}), ...(ledgerReversals.length ? { ledgerReversals } : {}) },
    cursors: originalCursors,
  };
}
