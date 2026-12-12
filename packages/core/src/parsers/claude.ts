import { localEvidence, validUsageFields } from '../local-metrics.js';
import { createHash } from 'node:crypto';
import { usageSessionReference } from '../account-reference.js';
import { normalizeServiceTier, TOKEN_FIELDS, type RequestPricingFact } from '../pricing/request-pricing.js';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { sep } from 'node:path';

import type { CursorsFile, QueueBucket, TokenTotals } from '../types.js';
import {
  claudeCliProjectsDirs,
  claudeDesktopProjectsDirs,
  claudeProjectsDirs,
} from '../paths.js';
import { resolveProjectName } from '../project-name.js';
import { toUtcHalfHourStart } from '../queue/keys.js';
import { UNKNOWN_MODEL } from '../queue/align-unknown.js';
import { saveStreamSnapshot, streamDelta, streamSnapshot } from './stream-usage.js';
import { createJsonlLineReader } from './jsonl-tail.js';
import {
  accumulateBucket,
  bucketsFromState,
  computeTotalTokens,
  findJsonlFiles,
  type BucketAccumulator,
} from './shared.js';

export const CLAUDE_COLLECTOR_CLI = 'claude-code-cli';
export const CLAUDE_COLLECTOR_DESKTOP = 'claude-desktop';

/** Max lines to scan from file start for cwd (incremental sync may start mid-file). */
const CWD_PEEK_MAX_LINES = 80;

interface ClaudeCacheCreation {
  ephemeral_5m_input_tokens?: number;
  ephemeral_1h_input_tokens?: number;
}

interface ClaudeUsage {
  speed?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation?: ClaudeCacheCreation;
}

interface ClaudeMessage {
  type?: string;
  sessionId?: string;
  uuid?: string;
  timestamp?: string;
  requestId?: string;
  cwd?: string;
  message?: { id?: string; model?: string; usage?: ClaudeUsage };
}

function toCount(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Prefer the scalar total; fall back to 5m+1h TTL split when the scalar is missing. */
export function claudeCacheCreationTokens(usage: ClaudeUsage): number {
  const direct = toCount(usage.cache_creation_input_tokens);
  const breakdown = usage.cache_creation;
  const split = breakdown
    ? toCount(breakdown.ephemeral_5m_input_tokens) + toCount(breakdown.ephemeral_1h_input_tokens)
    : 0;
  return Math.max(direct, split);
}

export function claudeMessageDedupKey(obj: ClaudeMessage): string | null {
  const msgId = obj?.message?.id;
  if (typeof msgId !== 'string' || !msgId) return null;
  const reqId = obj?.requestId;
  return reqId ? `${msgId}:${reqId}` : msgId;
}

/** A fragment can fill in the request model but cannot erase an identified one. */
export function claudeStreamModel(previous: unknown, next: unknown): string {
  for (const model of [previous, next]) {
    if (typeof model === 'string' && model.trim() && model.trim() !== UNKNOWN_MODEL) return model.trim();
  }
  return UNKNOWN_MODEL;
}

export function normalizeClaudeUsage(u: ClaudeUsage): TokenTotals {
  const validCache = validUsageFields(
    [u.input_tokens],
    [
      u.cache_read_input_tokens,
      u.cache_creation_input_tokens,
      u.cache_creation?.ephemeral_5m_input_tokens,
      u.cache_creation?.ephemeral_1h_input_tokens,
    ],
  );
  const input = toCount(u.input_tokens);
  const output = toCount(u.output_tokens);
  const cacheCreation = claudeCacheCreationTokens(u);
  const cacheRead = toCount(u.cache_read_input_tokens);
  const body = {
    input_tokens: input,
    output_tokens: output,
    cached_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheCreation,
    reasoning_output_tokens: 0,
  };
  return {
    ...body,
    total_tokens: computeTotalTokens(body),
    conversation_count: 1,
    token_quality: 'recorded',
    local_metrics: localEvidence(1, true, validCache, validCache),
  };
}

export function claudeRequestPricingFact(id: string, timestamp: string, usage: ClaudeUsage, sessionId?: string): RequestPricingFact {
  const totals = normalizeClaudeUsage(usage);
  return { id: createHash('sha256').update(id).digest('hex'), timestamp,
    ...(typeof sessionId === 'string' && sessionId.trim() ? { sessionRef: usageSessionReference('claude', sessionId.trim()) } : {}),
    input_tokens: totals.input_tokens, output_tokens: totals.output_tokens, cached_input_tokens: totals.cached_input_tokens,
    cache_creation_input_tokens: totals.cache_creation_input_tokens, reasoning_output_tokens: totals.reasoning_output_tokens,
    requestInputTokens: totals.input_tokens + totals.cached_input_tokens + totals.cache_creation_input_tokens,
    ...(usage.speed !== undefined ? { serviceTier: normalizeServiceTier(usage.speed) } : {}),
    ...(usage.cache_creation?.ephemeral_5m_input_tokens !== undefined
      ? { cacheWrite5mTokens: toCount(usage.cache_creation.ephemeral_5m_input_tokens) } : {}),
    ...(usage.cache_creation?.ephemeral_1h_input_tokens !== undefined
      ? { cacheWrite1hTokens: toCount(usage.cache_creation.ephemeral_1h_input_tokens) } : {}),
  };
}

/** Queue and session history use the first billable clock and the same streaming counters. */
export function claudeSnapshot(next: TokenTotals, previous?: TokenTotals): TokenTotals {
  const snapshot = streamSnapshot(next, previous);
  const fact = snapshot.pricing_requests?.[0];
  if (fact && previous) {
    const old = previous.pricing_requests?.[0];
    const merged = { ...old, ...fact, timestamp: old?.timestamp ?? fact.timestamp };
    if (old?.sessionRef !== undefined && fact.sessionRef !== undefined && old.sessionRef !== fact.sessionRef) {
      merged.sessionRef = null;
    }
    for (const key of TOKEN_FIELDS) merged[key] = snapshot[key];
    // Duration counters describe disjoint parts of the same cumulative write.
    // Reserve earlier evidence first. Late or conflicting fragments can only
    // add evidence for writes whose duration has not already been accounted for.
    const writes = snapshot.cache_creation_input_tokens;
    const hour = Math.min(old?.cacheWrite1hTokens ?? 0, writes);
    const short = Math.min(old?.cacheWrite5mTokens ?? 0, writes - hour);
    if (merged.cacheWrite1hTokens !== undefined) {
      merged.cacheWrite1hTokens = Math.min(writes - short, Math.max(hour, merged.cacheWrite1hTokens));
    }
    if (merged.cacheWrite5mTokens !== undefined) {
      merged.cacheWrite5mTokens = Math.min(writes - (merged.cacheWrite1hTokens ?? 0), Math.max(short, merged.cacheWrite5mTokens));
    }
    merged.requestInputTokens = snapshot.input_tokens + snapshot.cached_input_tokens + snapshot.cache_creation_input_tokens;
    snapshot.pricing_requests = [merged];
  }
  return snapshot;
}

function projectRelativePath(
  filePath: string,
  projectsDir: string,
): string | null {
  const prefix = projectsDir + sep;
  return filePath.startsWith(prefix) ? filePath.slice(prefix.length) : null;
}

function extractProject(relative: string | null): string {
  if (!relative) return 'unknown';
  const firstSeg = relative.split(sep)[0];
  if (!firstSeg) return 'unknown';
  const parts = firstSeg.split('-').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]! : 'unknown';
}

/**
 * Read cwd from the start of a Claude session JSONL (lossy folder encoding is
 * unreliable when path segments contain hyphens). Used even when incremental
 * usage parse starts at a non-zero offset.
 */
export async function peekClaudeCwd(filePath: string): Promise<string | null> {
  if (!existsSync(filePath)) return null;
  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let lines = 0;
  try {
    for await (const line of rl) {
      lines += 1;
      if (lines > CWD_PEEK_MAX_LINES) break;
      if (!line.includes('"cwd"')) continue;
      let obj: ClaudeMessage;
      try {
        obj = JSON.parse(line) as ClaudeMessage;
      } catch {
        continue;
      }
      const cwd = typeof obj.cwd === 'string' ? obj.cwd.trim() : '';
      if (cwd) return cwd;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return null;
}

/** Prefer git toplevel from session cwd; fall back to encoded-path heuristic. */
export async function resolveClaudeProject(
  filePath: string,
  relative: string | null,
): Promise<string> {
  const cwd = await peekClaudeCwd(filePath);
  if (cwd) return resolveProjectName(cwd);
  return extractProject(relative);
}

interface PendingClaudeRow {
  model: string;
  project: string;
  collector: string;
  hourStart: string;
  totals: TokenTotals;
  missingModel?: boolean;
}

function underAnyRoot(filePath: string, roots: string[]): string | null {
  for (const root of roots) {
    const prefix = root.endsWith(sep) ? root : root + sep;
    if (filePath === root || filePath.startsWith(prefix)) return root;
  }
  return null;
}

/** Resolve collector from absolute JSONL path (CLI vs Desktop sandbox). */
export function claudeCollectorForFile(filePath: string): string {
  if (underAnyRoot(filePath, claudeDesktopProjectsDirs())) {
    return CLAUDE_COLLECTOR_DESKTOP;
  }
  if (underAnyRoot(filePath, claudeCliProjectsDirs())) {
    return CLAUDE_COLLECTOR_CLI;
  }
  // Fallback: treat as CLI if under any merged projects dir.
  return CLAUDE_COLLECTOR_CLI;
}

export async function listClaudeProjectFiles(): Promise<string[]> {
  const seen = new Set<string>();
  const files: string[] = [];
  for (const projectsDir of claudeProjectsDirs()) {
    for (const f of await findJsonlFiles(projectsDir)) {
      if (seen.has(f)) continue;
      seen.add(f);
      files.push(f);
    }
  }
  return files.sort();
}

function pricingUpdate(pricing_requests: RequestPricingFact[] | undefined): TokenTotals {
  return {
    pricing_requests, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0,
    cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0,
    conversation_count: 0, local_metrics: localEvidence(0, true, true, true), token_quality: 'recorded',
  };
}

export interface ParseClaudeResult {
  buckets: QueueBucket[];
  /** Zero-token evidence changes that require a matching persisted request. */
  pricingCorrections?: QueueBucket[];
  eventsParsed: number;
  filesProcessed: number;
}

export async function parseClaudeIncremental(
  cursors: CursorsFile,
  statsSince: string,
  selectedFiles?: readonly string[],
): Promise<{ result: ParseClaudeResult; cursors: CursorsFile }> {
  const files = selectedFiles ?? await listClaudeProjectFiles();
  const sinceMs = new Date(statsSince).getTime();
  const allProjectsDirs = claudeProjectsDirs();

  if (!cursors.claude) {
    cursors.claude = { files: {}, seenHashes: [], seenUsage: {} };
  }
  const claudeCursor = cursors.claude;
  if (!claudeCursor.seenUsage) claudeCursor.seenUsage = {};
  const seenUsage = claudeCursor.seenUsage;
  const legacyHashes = new Set(claudeCursor.seenHashes ?? []);
  const bucketState: BucketAccumulator = new Map();
  const corrections: BucketAccumulator = new Map();

  let eventsParsed = 0;
  let filesProcessed = 0;

  const commitRow = (row: PendingClaudeRow, dedup: string | null): void => {
    if (dedup) {
      const prev = Object.hasOwn(seenUsage, dedup) ? seenUsage[dedup] : undefined;
      const snapshot = row.totals;
      const model = claudeStreamModel(prev?.model, row.model);
      saveStreamSnapshot(seenUsage, dedup, { ...snapshot, model });
      if (!prev && legacyHashes.has(dedup)) return;
      let delta = streamDelta(snapshot, prev);
      const pricingChanged = JSON.stringify(prev?.pricing_requests) !== JSON.stringify(snapshot.pricing_requests);
      const modelAdded = prev && model !== UNKNOWN_MODEL && model !== prev.model;
      if (!delta && !pricingChanged && !modelAdded) return;
      delta ??= pricingUpdate(snapshot.pricing_requests);
      delta.pricing_requests = snapshot.pricing_requests;
      accumulateBucket(
        bucketState,
        'claude',
        model,
        row.project,
        toUtcHalfHourStart(prev?.pricing_requests?.[0]?.timestamp ?? '') ?? row.hourStart,
        delta,
        row.collector,
      );
      eventsParsed += 1;
      return;
    }
    row.totals.local_metrics = {
      ...row.totals.local_metrics!,
      requestCount: 0,
      requestCountComplete: false,
      missingReasons: [
        ...row.totals.local_metrics!.missingReasons,
        'ambiguous_request',
      ],
    };
    accumulateBucket(
      bucketState,
      'claude',
      row.model,
      row.project,
      row.hourStart,
      row.totals,
      row.collector,
    );
    eventsParsed += 1;
  };

  async function readFragments(filePath: string, project: string, collector: string, startOffset: number, endExclusive?: number) {
    const reader = createJsonlLineReader(filePath, startOffset, { endExclusive });
    const replay = endExclusive !== undefined;
    const keyedRows = new Map<string, PendingClaudeRow>();
    const unkeyedRows: PendingClaudeRow[] = [];

    for await (const line of reader) {
      if (!line.includes('"usage"')) continue;
      let obj: ClaudeMessage;
      try {
        obj = JSON.parse(line) as ClaudeMessage;
      } catch {
        continue;
      }
      if (obj.type !== 'assistant') continue;
      const usage = obj.message?.usage;
      if (!usage) continue;

      const ts = obj.timestamp;
      if (!ts) continue;
      const hourStart = toUtcHalfHourStart(ts);
      if (!hourStart) continue;
      if (new Date(hourStart).getTime() < sinceMs) continue;

      const totals = normalizeClaudeUsage(usage);
      if (totals.total_tokens === 0) continue;
      const dedup = claudeMessageDedupKey(obj);
      if (replay && (!dedup || !Object.hasOwn(seenUsage, dedup))) continue;
      if (dedup) totals.pricing_requests = [claudeRequestPricingFact(dedup, ts, usage, obj.sessionId)];

      const pending: PendingClaudeRow = {
        model: claudeStreamModel(undefined, obj.message?.model),
        hourStart,
        totals,
        project,
        collector,
      };
      if (dedup) {
        const first = keyedRows.get(dedup);
        const previous = first?.totals ?? (!replay && Object.hasOwn(seenUsage, dedup) ? seenUsage[dedup] : undefined);
        keyedRows.set(dedup, {
          ...pending,
          model: claudeStreamModel(first?.model, pending.model),
          missingModel: first?.missingModel || pending.model === UNKNOWN_MODEL,
          totals: claudeSnapshot(totals, previous),
          hourStart: first?.hourStart ?? pending.hourStart,
        });
      } else {
        unkeyedRows.push(pending);
      }
    }

    return { reader, keyedRows, unkeyedRows };
  }

  for (const filePath of files) {
    const st = await stat(filePath).catch(() => null);
    if (!st?.isFile()) continue;

    const prev = claudeCursor.files[filePath];
    const inode = st.ino;
    const sameInode = prev && prev.inode === inode;
    const truncated = sameInode && (prev.offset ?? 0) > st.size;
    const startOffset = sameInode && !truncated ? (prev.offset ?? 0) : 0;

    const upgrade = startOffset > 0 && prev?.streamRevision === undefined;
    // Skip before resolving project: the cwd peek opens the file, which would
    // otherwise re-read every session file on every poll round.
    if (!upgrade && sameInode && !truncated && startOffset >= st.size) {
      continue;
    }

    const projectsDir = allProjectsDirs.find((d) => filePath.startsWith(d + sep));
    const relative = projectsDir ? projectRelativePath(filePath, projectsDir) : null;
    const project =
      startOffset > 0 && prev?.project
        ? prev.project
        : await resolveClaudeProject(filePath, relative);
    const collector = claudeCollectorForFile(filePath);

    if (upgrade) {
      const prefix = await readFragments(filePath, project, collector, 0, startOffset);
      for (const [id, row] of prefix.keyedRows) {
        const stored = Object.hasOwn(seenUsage, id) ? seenUsage[id] : undefined;
        const old = stored?.pricing_requests?.[0], fact = row.totals.pricing_requests?.[0];
        if (!stored || !old || !fact || old.id !== fact.id || old.timestamp !== fact.timestamp
          || old.sessionRef !== fact.sessionRef || old.sessionRef === null
          || TOKEN_FIELDS.some(key => old[key] !== fact[key] || stored[key] !== fact[key])) continue;
        const model = claudeStreamModel(stored.model, row.model);
        const updated = claudeSnapshot(row.totals, stored).pricing_requests![0]!;
        // Do not change other pricing or ownership evidence during the upgrade.
        const corrected = { ...old, cacheWrite1hTokens: updated.cacheWrite1hTokens, cacheWrite5mTokens: updated.cacheWrite5mTokens };
        saveStreamSnapshot(seenUsage, id, { ...stored, model, pricing_requests: [corrected] });
        if (!(row.missingModel && model !== UNKNOWN_MODEL) && old.cacheWrite1hTokens === corrected.cacheWrite1hTokens
          && old.cacheWrite5mTokens === corrected.cacheWrite5mTokens) continue;
        accumulateBucket(corrections, 'claude', model, project, row.hourStart, pricingUpdate([corrected]), collector);
      }
    }
    const { reader, keyedRows, unkeyedRows } = await readFragments(filePath, project, collector, startOffset);
    for (const [dedup, row] of keyedRows) {
      commitRow(row, dedup);
    }
    for (const row of unkeyedRows) {
      commitRow(row, null);
    }

    claudeCursor.files[filePath] = { inode, offset: reader.nextOffset, project, streamRevision: 1 };
    filesProcessed += 1;
  }

  // Retain identities for as long as logs can be replayed (truncation/range changes).
  claudeCursor.seenUsage = seenUsage;
  const remainingLegacy = Array.from(legacyHashes).filter(
    (k) => !claudeCursor.seenUsage![k],
  );
  claudeCursor.seenHashes = [
    ...remainingLegacy,
    ...Object.keys(claudeCursor.seenUsage),
  ];

  return {
    result: {
      buckets: bucketsFromState(bucketState, 'claude'),
      ...(corrections.size ? { pricingCorrections: bucketsFromState(corrections, 'claude') } : {}),
      eventsParsed,
      filesProcessed,
    },
    cursors,
  };
}
