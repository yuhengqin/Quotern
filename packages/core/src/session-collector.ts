import { createHash, randomUUID } from 'node:crypto';
import { museRecords, orderedMuseFiles } from './parsers/muse.js';
import { createReadStream, type Stats } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, join, dirname, sep } from 'node:path';
import { lock } from 'proper-lockfile';
import { withDataTransaction } from './data-transaction.js';
import { createJsonlLineReader } from './parsers/jsonl-tail.js';
import {
  discoverSessionInputs, extractSessionMessage, extractSessionTimingEvents, mergeSessionTimingEvent, readSessionSnapshot,
  type CollectedSessionMessage, type SessionFileContext, type SessionInput,
} from './session-sources.js';
import { aggregateSessionMetrics, type SessionMetricOptions, type SessionMetrics } from './session-metrics.js';
import type { SessionTimingEvent } from './task-timing.js';
import { clearProjectResolutionCache } from './session-project.js';
import { mergeSessionObservation, type SessionObservation } from './session-observation.js';
import { collectSessionTitle, readAntigravityNames, sessionTitleKey, type SessionTitle } from './session-titles.js';
import { resolveAntigravityRoots } from './parsers/antigravity.js';
import { extractSessionEvidence, type SessionEvidence } from './session-insights.js';
import { extractSessionObservations } from './session-observation.js';
import { createCodexLineReader, logicalCodexPath } from './parsers/codex-log-reader.js';
import { releaseReplayKey, replayKey } from './parsers/codex-replay.js';
import type { TokenUsage } from './parsers/codex-usage.js';
import { localDateAndHour } from './timezone.js';
import { inTimeBounds } from './usage-window.js';

const VERSION = 13;
// A file may be offline when its source is upgraded. Only advance its accounting
// revision after reading the original log, without invalidating other agents.
const USAGE_REVISION = new Map([['codex', 1], ['claude', 2], ['pi', 1], ['omp', 1]]);
interface FileSnapshot {
  usageRevision?: number;
  commandRevision?: number;
  titleRevision?: number;
  evidence?: Record<string, SessionEvidence>;
  complete: boolean;
  size: number;
  mtimeMs: number;
  ino: number;
  offset: number;
  guard: string;
  context: SessionFileContext;
  messages: Record<string, CollectedSessionMessage>;
  timings?: Record<string, SessionTimingEvent>;
  observations?: Record<string, SessionObservation>;
  titles?: Record<string, SessionTitle>;
}
interface SourceSnapshot {
  version: number;
  source: string;
  complete: boolean;
  files: Record<string, FileSnapshot>;
}
interface SourceVersion { current: boolean; cacheable: boolean }
interface CachedSource { stamp: string; value: SourceSnapshot; version: SourceVersion }
const cache = new Map<string, CachedSource>();
const snapshotVersions = new WeakMap<SourceSnapshot, SourceVersion>();
const historyVersions = new WeakMap<SessionObservation[], SourceVersion[]>();
const pendingSources = new Map<string, Promise<SourceSnapshot | null>>();
const materializedSources = new WeakMap<SourceSnapshot, ReturnType<typeof materialize>>();
const sourcePath = (dataDir: string, source: string) => join(dataDir, 'sessions', `${source}.json`);
const validSource = (source: string) => /^[a-z][a-z0-9-]*$/.test(source);

/** Keep validity out of the history's plain-data/backup/demo contract. */
export function isSessionHistoryCurrent(history: SessionHistory): boolean {
  return historyVersions.get(history.observations)?.every(version => version.current) ?? true;
}

export function canCacheSessionHistory(history: SessionHistory): boolean {
  return historyVersions.get(history.observations)?.every(version => version.current && version.cacheable) ?? true;
}

function discardRetiredHistories(): void {
  for (const [key, entry] of histories) if (!canCacheSessionHistory(entry.history)) histories.delete(key);
}

function retireSource(path: string, expected: CachedSource | undefined): void {
  // A failed old read must not invalidate a newer successful load.
  if (!expected || cache.get(path) !== expected) return;
  expected.version.current = false;
  expected.version.cacheable = false;
  cache.delete(path);
  discardRetiredHistories();
}

async function loadSource(path: string, source: string): Promise<SourceSnapshot | null> {
  const previous = cache.get(path);
  try {
    const st = await stat(path), stamp = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
    const hit = cache.get(path);
    if (hit?.stamp === stamp) return hit.value;
    retireSource(path, hit);
    const key = JSON.stringify([path, stamp]);
    let pending = pendingSources.get(key);
    if (!pending) {
      pending = (async () => {
        const value = JSON.parse(await readFile(path, 'utf8')) as SourceSnapshot;
        if (![3, 4, 5, 6, 7, 8, 9, 10, 11, 12, VERSION].includes(value.version) || value.source !== source || !value.files || typeof value.files !== 'object') return null;
        const after = await stat(path);
        // A sync may rename a newer snapshot while this read is in flight.
        if (`${after.mtimeMs}:${after.ctimeMs}:${after.size}:${after.ino}` !== stamp) return loadSource(path, source);
        retireSource(path, cache.get(path));
        const version = { current: true, cacheable: true };
        snapshotVersions.set(value, version);
        cache.set(path, { stamp, value, version });
        while (cache.size > 64) {
          const oldest = cache.keys().next().value!;
          // Capacity eviction doesn't make a completed read incorrect. It only
          // prevents it from retaining another persistent history/range graph.
          cache.get(oldest)!.version.cacheable = false;
          cache.delete(oldest);
        }
        discardRetiredHistories();
        return value;
      })().finally(() => pendingSources.delete(key));
      pendingSources.set(key, pending);
    }
    return await pending;
  } catch { retireSource(path, previous); return null; }
}

/** Verify the entire consumed prefix, including in-place middle rewrites. */
async function prefixGuard(path: string, size: number): Promise<string> {
  const digest = createHash('sha256');
  if (size > 0) {
    for await (const chunk of createReadStream(path, { start: 0, end: size - 1 })) digest.update(chunk as Buffer);
  }
  return digest.digest('hex');
}

function materialize(snapshot: SourceSnapshot): { messages: CollectedSessionMessage[]; timings: SessionTimingEvent[]; complete: boolean } {
  const groups = new Map<string, { parentId?: string; messages: Map<string, CollectedSessionMessage> }>();
  let complete = snapshot.complete;
  const timings = new Map<string, SessionTimingEvent>();
  for (const file of Object.values(snapshot.files)) {
    for (const event of Object.values(file.timings ?? {})) {
      if (snapshot.source === 'dsh' && file.context.parentId && event.seq !== undefined && event.seq <= (file.context.inheritedThrough ?? -1)) continue;
      const key = JSON.stringify([event.sessionId, event.id]);
      timings.set(key, mergeSessionTimingEvent(timings.get(key), event));
    }
    for (const message of Object.values(file.messages)) {
      if (snapshot.source === 'kimi' && file.context.kimiCanonicalAssistant && message.id.startsWith('step:')) continue;
      if (snapshot.source === 'dsh' && file.context.parentId && message.seq !== undefined && message.seq <= (file.context.inheritedThrough ?? -1)) continue;
      const group = groups.get(message.sessionId) ?? { parentId: file.context.parentId, messages: new Map() };
      group.parentId ??= file.context.parentId;
      const previous = group.messages.get(message.id);
      if (!previous || message.timestamp > previous.timestamp) group.messages.set(message.id, message);
      groups.set(message.sessionId, group);
    }
  }
  const result: CollectedSessionMessage[] = [];
  for (const group of groups.values()) {
    const rows = [...group.messages.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    let copied = 0;
    if (group.parentId && snapshot.source === 'codex') {
      const parent = groups.get(group.parentId);
      if (!parent) complete = false;
      else {
        const originals = [...parent.messages.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
        for (let start = 0; start < originals.length; start++) {
          let length = 0;
          while (length < rows.length && start + length < originals.length
            && rows[length]!.replayKey && rows[length]!.replayKey === originals[start + length]!.replayKey
            && (rows[length]!.id === originals[start + length]!.id || rows[length]!.timestamp === originals[start + length]!.timestamp)) length++;
          copied = Math.max(copied, length);
        }
      }
    }
    result.push(...rows.slice(copied));
  }
  return { messages: result, timings: [...timings.values()], complete };
}

async function saveSource(path: string, value: SourceSnapshot): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    for (let attempt = 0;; attempt++) {
      try { await rename(temporary, path); break; }
      catch (error) {
        if (attempt >= 3 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
      }
    }
    retireSource(path, cache.get(path));
  } finally { await unlink(temporary).catch(() => {}); }
}

function sessionFileStamp(st: Stats, wal: Stats | null) {
  return {
    size: st.size + (wal?.size ?? 0), mtimeMs: Math.max(st.mtimeMs, wal?.mtimeMs ?? 0),
    ino: st.ino, offset: st.size,
  };
}

function atEndOfFile(file: FileSnapshot, stamp: ReturnType<typeof sessionFileStamp>): boolean {
  return file.size === stamp.size && file.mtimeMs === stamp.mtimeMs && file.ino === stamp.ino && file.offset === stamp.offset;
}

/** The summary index has its own lifetime. Replacing a step database must not discard its name. */
async function refreshAntigravityNames(next: SourceSnapshot, sessionsChanged: boolean): Promise<boolean> {
  let dirty = false;
  const files = Object.entries(next.files);
  for (const root of resolveAntigravityRoots()) {
    const path = join(root, 'conversation_summaries.db');
    const inputs = files.filter(([key]) => key !== path && key.startsWith(root + sep));
    if (!inputs.length) continue;
    const st = await stat(path).catch(() => null);
    if (!st?.isFile()) continue;
    const stamp = sessionFileStamp(st, await stat(path + '-wal').catch(() => null));
    const old = next.files[path];
    if (!sessionsChanged && old?.complete && atEndOfFile(old, stamp)) continue;
    const names = readAntigravityNames(path);
    if (!names) continue;
    const titles = { ...old?.titles }, evidence = { ...old?.evidence };
    for (const [, file] of inputs) {
      const { sessionId } = file.context;
      const name = names.get(sessionId);
      if (!name) continue;
      if (name.title) titles[sessionId] = { title: name.title, priority: 1 };
      else delete titles[sessionId];
      const key = JSON.stringify([sessionId, 'metadata:agent-name']);
      const first = name.agentNickname && Object.values(file.messages)[0];
      if (first) evidence[key] = {
        source: 'antigravity', sessionId, id: 'metadata:agent-name', kind: 'metadata',
        timestamp: first.timestamp, agentNickname: name.agentNickname,
      };
      else delete evidence[key];
    }
    next.files[path] = {
      complete: true, ...stamp, guard: '',
      context: { sessionId: basename(path, '.db') }, messages: {}, titles, evidence,
    };
    dirty = true;
  }
  return dirty;
}

/** Independent cursors allow initial backfill even when Token parsing is at EOF. */
export async function syncSessionSource(
  dataDir: string,
  source: string,
  discovered?: { inputs: SessionInput[]; complete: boolean },
): Promise<boolean> {
  return withDataTransaction(dataDir, () => syncSessionSourceUnlocked(dataDir, source, discovered));
}
async function syncSessionSourceUnlocked(dataDir: string, source: string, discovered?: { inputs: SessionInput[]; complete: boolean }): Promise<boolean> {
  if (!validSource(source)) throw new Error('invalid_session_source');
  clearProjectResolutionCache();
  const discovery = discovered ?? await discoverSessionInputs(source);
  // Unsupported sources have no input adapter. Their presence is reported by
  // readSessionMetrics using the actual usage sources, without creating files.
  if (!discovery.complete && discovery.inputs.length === 0) return false;
  const dir = join(dataDir, 'sessions');
  await mkdir(dir, { recursive: true });
  const path = sourcePath(dataDir, source);
  const release = await lock(path, { realpath: false, retries: { retries: 10, minTimeout: 25, maxTimeout: 250 }, stale: 60_000 });
  try {
    const previous = await loadSource(path, source);
    const migrated = previous?.version === VERSION;
    // Re-read a revision-1 archive once only when it has a pre-ordinal counterpart.
    const legacy = source === 'codex' ? legacyRollouts(previous?.files ?? {}) : undefined;
    const next: SourceSnapshot = { version: VERSION, source, complete: discovery.complete, files: { ...(previous?.files ?? {}) } };
    let dirty = !migrated || !previous || previous.complete !== next.complete;
    for (const input of discovery.inputs) {
      try {
        const st = await stat(input.path);
        const old = next.files[input.path];
        const counterpart = legacy?.get(rolloutName(input.path));
        const matchRelease = counterpart !== undefined && counterpart !== input.path;
        const usageRevision = matchRelease ? 2 : USAGE_REVISION.get(source);
        // Only known shell calls need the new command evidence. Missing archives keep their last projection.
        const refreshCommands = !old?.commandRevision && (source === 'codex' || source === 'claude')
          && Object.values(old?.evidence ?? {}).some(e => e.operation?.kind === 'command');
        // The first title-aware sync must see names before the existing EOF cursor.
        const inlineTitles = source === 'pi' || source === 'dsh';
        const reusable = migrated && old?.complete && !refreshCommands && (!inlineTitles || old.titleRevision === 1)
          && (usageRevision === undefined || old.usageRevision === usageRevision);
        const wal = input.kind === 'sqlite' ? await stat(`${input.path}-wal`).catch(() => null) : null;
        const stamp = sessionFileStamp(st, wal);
        if (reusable && atEndOfFile(old, stamp)) continue;
        let append = false;
        if (reusable && input.kind === 'jsonl' && old.ino === st.ino && st.size > old.offset && old.size <= st.size) {
          append = old.guard === await prefixGuard(input.path, old.offset);
        }
        const context: SessionFileContext = append ? structuredClone(old!.context) : { sessionId: input.sessionId };
        if(source==='grok')try{const signals=JSON.parse(await readFile(join(dirname(input.path),'signals.json'),'utf8'));context.observationModel=typeof signals.primaryModelId==='string'?signals.primaryModelId:typeof signals.model==='string'?signals.model:undefined;}catch{/* Unknown model remains unknown. */}
        const messages = append ? { ...old!.messages } : {};
        const timings = append ? { ...old!.timings } : {};
        const observations: Record<string,SessionObservation> = append ? { ...old!.observations } : Object.fromEntries(Object.entries(old?.observations ?? {}).filter(([,e])=>e.cumulative));
        const evidence: Record<string,SessionEvidence> = append ? { ...old!.evidence } : {};
        const titles: Record<string, SessionTitle> = append ? { ...old!.titles } : {};
        const addObservation = (event: SessionObservation) => {
          if(event.cumulative){const latest=Object.values(observations).filter(e=>e.cumulative&&e.sessionId===event.sessionId).sort((a,b)=>b.timestamp.localeCompare(a.timestamp))[0];if(latest?.tokens===event.tokens)return;}
          const key = JSON.stringify([event.sessionId, event.id]);
          if (source === 'muse' && observations[key]) return;
          observations[key] = mergeSessionObservation(observations[key], event);
        };
        const addTiming = (event: SessionTimingEvent) => {
          const key = JSON.stringify([event.sessionId, event.id]);
          timings[key] = mergeSessionTimingEvent(timings[key], event);
        };
        let fileComplete = true;
        let offset = st.size;
        if (input.kind === 'jsonl' || source === 'codex' && input.kind === 'zstd') {
          const reader = source === 'codex' ? createCodexLineReader(input.path, append ? old!.offset : 0) : createJsonlLineReader(input.path, append ? old!.offset : 0);
          for await (const line of reader) {
            let record: Record<string, unknown>;
            try { record = JSON.parse(line) as Record<string, unknown>; } catch { fileComplete = false; continue; }
            for (const item of source === 'muse' ? museRecords(record) : [record]) {
            const record = item;
            const message = extractSessionMessage(source, record, context);
            collectSessionTitle(titles, source, record, context);
            if (message) messages[JSON.stringify([message.sessionId, message.id])] = message;
            for (const observation of extractSessionObservations(source, record, context, matchRelease)) addObservation(observation);
            for (const event of extractSessionEvidence(source, record, context)) {const {workingDirectory: _localDirectory,...safe}=event; evidence[JSON.stringify([event.sessionId,event.id])] = safe;}
            for (const event of extractSessionTimingEvents(source, record, context, message)) addTiming(event);
            }
          }
          offset = source === 'codex' && input.kind === 'zstd' ? st.size : reader.nextOffset;
        } else {
          const snapshotTimings: SessionTimingEvent[] = [];
          const snapshotObservations: SessionObservation[] = [];
          const snapshotEvidence: SessionEvidence[] = [];
          for (const message of readSessionSnapshot(input, source, context, snapshotTimings, snapshotObservations, snapshotEvidence, titles)) messages[JSON.stringify([message.sessionId, message.id])] = message;
          for (const event of snapshotEvidence) {const {workingDirectory: _localDirectory,...safe}=event;evidence[JSON.stringify([event.sessionId,event.id])] = safe;}
          for (const event of snapshotTimings) addTiming(event);
          for (const event of snapshotObservations) addObservation(event);
        }
        fileComplete = fileComplete && !context.incomplete && (source !== 'kimi' || context.kimiContext === true);
        if (source === 'muse' && context.projectLabel) for (const observation of Object.values(observations)) observation.projectLabel = context.projectLabel;
        if (source === 'codex' && context.legacyCodexMessages && !context.canonicalCodexMessages) fileComplete = false;
        if (source === 'codex' || source === 'claude') {
          const latest = new Map<string, string>();
          const recordClock = ({ sessionId, timestamp }: CollectedSessionMessage | SessionObservation) => {
            if (timestamp > (latest.get(sessionId) ?? '')) latest.set(sessionId, timestamp);
          };
          Object.values(messages).forEach(recordClock);
          Object.values(observations).forEach(recordClock);
          for (const [sessionId, timestamp] of latest) {
            evidence[JSON.stringify([sessionId, 'coverage'])] = {
              source, sessionId, id: 'coverage', kind: 'coverage', timestamp, complete: fileComplete && !append,
            };
          }
        }
        next.files[input.path] = {
          ...(usageRevision !== undefined ? { usageRevision } : {}),
          ...(inlineTitles ? { titleRevision: 1 } : {}),
          ...(source === 'codex' || source === 'claude' ? { commandRevision: 1 } : {}),
          complete: fileComplete, ...stamp, offset, guard: input.kind === 'jsonl' ? await prefixGuard(input.path, offset) : '',
          context, messages, timings, observations, titles, evidence,
        };
        dirty = true;
      } catch {
        // A locked DB, incomplete JSON snapshot or temporary read error keeps
        // the last successful metadata instead of turning known history to 0.
        next.complete = false;
        const old = next.files[input.path];
        next.files[input.path] = old ? { ...old, complete: false } : {
          complete: false, size: 0, mtimeMs: 0, ino: 0, offset: 0, guard: '',
          context: { sessionId: input.sessionId }, messages: {},
        };
        dirty = true;
      }
    }
    if (source === 'antigravity' && await refreshAntigravityNames(next, dirty)) dirty = true;
    next.complete = next.complete && Object.values(next.files).every((file) => file.complete);
    if (previous?.complete !== next.complete) dirty = true;
    if (!dirty) return false;
    const before = previous ? materialize(previous) : null;
    const after = materialize(next);
    const changed = !before || before.complete !== after.complete || JSON.stringify(before.messages) !== JSON.stringify(after.messages) || JSON.stringify(before.timings) !== JSON.stringify(after.timings)
      || JSON.stringify(Object.values(previous?.files ?? {}).map(file => [file.observations, file.titles,file.evidence])) !== JSON.stringify(Object.values(next.files).map(file => [file.observations, file.titles,file.evidence]));
    await saveSource(path, next);
    return changed;
  } finally { await release(); }
}

export interface SessionHistory {
  messages: CollectedSessionMessage[]; timingEvents: SessionTimingEvent[]; observations: SessionObservation[];
  evidence: SessionEvidence[]; titles: Map<string, SessionTitle>; missingSources: string[]; codexParents: Map<string, string>;
}
const histories = new Map<string, { snapshots: (SourceSnapshot | null)[]; history: SessionHistory; incomplete: Set<string>; missing: Set<string> }>();

// Codex moves a dated rollout into archived_sessions and may also compress it.
// Keep separate Codex homes and different rollout names independent.
function rolloutName(path: string): string {
  const logical = logicalCodexPath(path).replaceAll('\\', '/');
  return logical.replace(/\/(?:archived_sessions|sessions)\/(?:[^/]+\/)*([^/]+)$/, '/$1');
}

function legacyRollouts(files: Record<string, FileSnapshot>) {
  const names = new Map<string, string | null>();
  for (const [path, file] of Object.entries(files)) {
    if (file.usageRevision || !file.observations) continue;
    const name = rolloutName(path);
    names.set(name, names.has(name) ? null : path);
  }
  return names;
}

// v1.1.3 hashed JSON in original field order. Codex writes cached input
// before output, while a saved observation lists output first.
function codexFieldOrder({ input_tokens, cached_input_tokens, ...rest }: TokenUsage) {
  return { input_tokens, cached_input_tokens, ...rest };
}

// Offline archives have no raw records. Only accept a candidate after the
// archived hash confirms every field (including explicit zeroes) and the
// original snapshot independently confirms the release hash.
function* offlineReleaseKeys(event: SessionObservation, context: SessionFileContext, running: Map<string, TokenUsage>) {
  const parts = event.tokenParts;
  if (!parts || !event.requestKnown) return;
  const full = {
    input_tokens: parts.input_tokens + parts.cached_input_tokens,
    output_tokens: parts.output_tokens + parts.reasoning_output_tokens,
    cached_input_tokens: parts.cached_input_tokens,
    ...(parts.cache_creation_input_tokens ? { cache_creation_input_tokens: parts.cache_creation_input_tokens } : {}),
    reasoning_output_tokens: parts.reasoning_output_tokens,
    total_tokens: event.tokens,
  };
  const sparse = Object.fromEntries(Object.entries(full).filter(([key, n]) => key !== 'total_tokens' && n > 0));
  const saved = context.observationCodexTotals?.['model:' + event.model];
  const totals: (TokenUsage | undefined)[] = [undefined];
  if (saved) {
    // Only the final cumulative snapshot was persisted. Earlier snapshots
    // can sometimes be verified from the ordered calls in the same file.
    const sum = running.get(event.model) ?? {};
    for (const key of Object.keys(full) as (keyof typeof full)[]) {
      if (Object.hasOwn(saved, key)) sum[key] = (sum[key] ?? 0) + (full[key] ?? 0);
    }
    running.set(event.model, sum);
    totals.push(sum, saved);
  }
  for (const total of totals) {
    for (const last of [full, sparse, { ...sparse, total_tokens: event.tokens }]) {
      const info = { total_token_usage: total, last_token_usage: last };
      if (replayKey(info, event.timestamp) !== event.replayKey) continue;
      yield releaseReplayKey(info);
      yield releaseReplayKey({ total_token_usage: total && codexFieldOrder(total), last_token_usage: codexFieldOrder(last) });
      return;
    }
  }
}

// Only suppress older observations. Two new calls can have the same time
// and usage but different ordinals, and both must remain billable.
function upgradedCodexReplays(files: Record<string, FileSnapshot>): Set<SessionObservation> | undefined {
  const legacy = legacyRollouts(files);
  if (!legacy.size) return;
  const identity = (name: string, event: SessionObservation, key: string) =>
    JSON.stringify([name, event.sessionId, event.timestamp, event.model, key]);
  const current = new Set<string>();
  for (const [path, file] of Object.entries(files)) {
    if (!file.usageRevision) continue;
    const name = rolloutName(path);
    if (!legacy.has(name)) continue;
    const running = new Map<string, TokenUsage>();
    for (const event of Object.values(file.observations ?? {})) {
      if (!event.replayKey || event.codexCompactionId) continue;
      if (file.complete && file.guard) current.add(identity(name, event, 'file:' + file.guard));
      current.add(identity(name, event, event.replayKey));
      if (event.codexReleaseReplayKey) current.add(identity(name, event, event.codexReleaseReplayKey));
      else if (file.usageRevision === 1) {
        for (const key of offlineReleaseKeys(event, file.context, running)) current.add(identity(name, event, key));
      }
    }
  }
  if (!current.size) return;
  const matched = new Set<SessionObservation>();
  for (const [path, file] of Object.entries(files)) {
    if (file.usageRevision) continue;
    const name = rolloutName(path);
    for (const event of Object.values(file.observations ?? {})) {
      if (!event.replayKey || event.codexCompactionId) continue;
      if (current.has(identity(name, event, event.replayKey)) ||
        (file.guard && current.has(identity(name, event, 'file:' + file.guard)))) matched.add(event);
    }
  }
  return matched;
}

export async function readSessionHistory(
  dataDir: string,
  usageSources: readonly string[],
  options: SessionMetricOptions = {},
): Promise<SessionHistory> {
  const directory = join(dataDir, 'sessions');
  const listed = await readdir(directory).catch(() => null);
  const files = listed ?? [];
  if (listed) {
    const present = new Set(files.map(file => join(directory, file)));
    for (const [path, entry] of cache) if (dirname(path) === directory && !present.has(path)) retireSource(path, entry);
  }
  const sources = [...new Set([...usageSources, ...(options.sources ?? []), ...files.filter((file) => file.endsWith('.json')).map((file) => file.slice(0, -5))])]
    .filter(source => validSource(source) && (!options.sources?.length || options.sources.includes(source))).sort();
  const snapshots = await Promise.all(sources.map(source => loadSource(sourcePath(dataDir, source), source)));
  const historyKey = JSON.stringify([dataDir, sources]);
  let cached = histories.get(historyKey);
  if (!cached || !canCacheSessionHistory(cached.history) || !snapshots.every((value, index) => value === cached!.snapshots[index])) {
  const messages: CollectedSessionMessage[] = [];
  const timingEvents: SessionTimingEvent[] = [];
  const evidence: SessionEvidence[] = [];
  const observations = new Map<string, SessionObservation>();
  const titles = new Map<string, SessionTitle>();
  const missingSources: string[] = [];
  const codexParents = new Map<string, string>();
  const incomplete = new Set<string>(), missing = new Set<string>();
  for (const [index, source] of sources.entries()) {
    const stored = snapshots[index];
    if (!stored) { missing.add(source); continue; }
    let result = materializedSources.get(stored);
    if (!result) { result = materialize(stored); materializedSources.set(stored, result); }
    if (!result.complete) incomplete.add(source);
    for (const file of Object.values(stored.files)) for (const event of Object.values(file.evidence??{})) {
      evidence.push(event);
    }
    if (source === 'codex') for (const file of Object.values(stored.files)) if (file.context.parentId && file.context.sessionId) codexParents.set(file.context.sessionId, file.context.parentId);
    messages.push(...result.messages);
    timingEvents.push(...result.timings);
    for (const file of Object.values(stored.files)) for (const [id, value] of Object.entries(file.titles ?? {})) {
      const key = sessionTitleKey(source, id);
      if (value.priority >= (titles.get(key)?.priority ?? 0)) titles.set(key, value);
    }
    const sourceFiles = source === 'muse' ? orderedMuseFiles(stored.files) : Object.values(stored.files);
    const upgraded = source === 'codex' ? upgradedCodexReplays(stored.files) : undefined;
    for (const file of sourceFiles) for (const event of Object.values(file.observations ?? {})) {
      if (upgraded?.has(event)) continue;
      if(source==='dsh'&&file.context.parentId&&event.seq!==undefined&&event.seq<=(file.context.inheritedThrough??-1))continue;
      const key = JSON.stringify([event.source, source === 'muse' ? '' : event.sessionId, event.id]);
      if (source === 'muse' && observations.has(key)) continue;
      observations.set(key, mergeSessionObservation(observations.get(key), event));
    }
  }
  cached = { snapshots, incomplete, missing, history: { messages, timingEvents, observations: [...observations.values()], evidence, titles, missingSources, codexParents } };
  // Bind tokens to the snapshots actually read, not a newer cache[path] entry.
  historyVersions.set(cached.history.observations, snapshots.flatMap(snapshot => snapshot ? [snapshotVersions.get(snapshot)!] : []));
  histories.delete(historyKey);
  if (canCacheSessionHistory(cached.history)) histories.set(historyKey, cached);
  while (histories.size > 8) histories.delete(histories.keys().next().value!);
  }
  const { history, missing, incomplete } = cached;
  const required = new Set([...usageSources, ...(options.sources ?? [])]);
  const missingSources = sources.filter(source => {
    if (missing.has(source)) return required.has(source);
    if (usageSources.includes(source) && !history.messages.some(message => message.source === source)) return true;
    if (!incomplete.has(source)) return false;
    if (required.has(source)) return true;
    return history.messages.some(message => {
      if (message.source !== source || !message.id || !message.sessionId || !Number.isFinite(Date.parse(message.timestamp)) || !inTimeBounds(message.timestamp, options)) return false;
      const date = localDateAndHour(message.timestamp, options.timeZone).date;
      return (!options.fromDate || date >= options.fromDate) && (!options.toDate || date <= options.toDate);
    });
  });
  return { ...history, missingSources };
}

export async function readSessionMetrics(
  dataDir: string,
  usageSources: readonly string[],
  options: SessionMetricOptions = {},
): Promise<SessionMetrics> {
  const { messages, timingEvents, missingSources } = await readSessionHistory(dataDir, usageSources, options);
  return aggregateSessionMetrics(messages, { ...options, missingSources, timingEvents });
}
