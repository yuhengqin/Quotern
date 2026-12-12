import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { bucketKey, monthFromHourStart } from './queue/keys.js';
import { cursorStamp, listQueueMonths, NEXT_CURSORS, PENDING_BATCH, PendingUsageError, pendingCursorStaged, readPendingBatch, visitJsonlFile } from './queue/storage.js';
import { validBucketCounts, validSnapshot } from './queue/validation.js';
import { activeRecoveryRows, mergeRecoveryRows, readRecoveryRows, RECOVERY_FILE, recoveryFloor } from './usage-recovery.js';
import { computeTokens, explainRowCost, getPricingFingerprint, getPricingSnapshot, projectPricingSnapshot, roundCostUsd, TOKEN_FIELDS, withPersistedPricing, type RowCostExplanation } from './pricing/index.js';
import { mergeTokenQuality } from './token-quality.js';
import { readUsageConfig, usageReportTotals } from './usage-report.js';
import { usageEventsForBucket, type UsageEvent, type UsageEventIssue } from './usage-event.js';
import { selectUsageBuckets, type UsageSelectionQuery } from './usage-selection.js';
import { localDateAndHour, localDateNow } from './timezone.js';
import type { QueueBucket } from './types.js';

export interface UsageHistoryQuery extends UsageSelectionQuery { all?: boolean }
export interface UsageHistoryPage { now?: Date; limit?: number; offset?: number }
interface Location { file: string; line: number }
type IssueCode = UsageEventIssue['code'] | 'invalid_bucket' | 'invalid_json' | 'invalid_encoding' | 'misfiled_month' | 'invalid_pending_cursors' | 'invalid_pending_batch'
  | 'duplicate_across_buckets' | 'invalid_manual_pricing' | 'invalid_overlay';
export interface UsageHistoryIssue extends Partial<Location> {
  code: IssueCode; bucketKey?: string; otherBucketKey?: string; evidenceRef?: string; index?: number; stored?: number; calculated?: number;
}
export interface UsageRevision extends Location {
  kind: 'initial' | 'repeated' | 'replacement' | 'pending' | 'recovery';
  tokens: number;
  deltaTokens: number;
  changes: string[];
  snapshot?: QueueBucket['snapshot'];
}
interface Page { limit: number; offset: number }
function paging({ limit = 100, offset = 0 }: UsageHistoryPage): Page {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('USAGE_HISTORY_INVALID_LIMIT');
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('USAGE_HISTORY_INVALID_OFFSET');
  return { limit, offset };
}

function diagnostics() {
  const counts: Partial<Record<IssueCode, number>> = {}, examples: UsageHistoryIssue[] = [];
  let count = 0;
  return {
    add(issue: UsageHistoryIssue) {
      counts[issue.code] = (counts[issue.code] ?? 0) + 1;
      count++;
      if (examples.length < 50) examples.push(issue);
    },
    report: () => ({ count, counts, examples }),
  };
}

async function stamps(dir: string) {
  const months = await listQueueMonths(dir);
  const files = ['config.json', 'cursors.json', 'pricing-manual.json', 'pricing-overlay.json', RECOVERY_FILE, PENDING_BATCH, NEXT_CURSORS,
    ...months.map(month => 'queue/' + month + '.jsonl')];
  const versions = await Promise.all(files.map(file => cursorStamp(join(dir, file))));
  return { months, versions, pending: Boolean(versions[files.indexOf(PENDING_BATCH)]) };
}

function changedFields(a: QueueBucket, b: QueueBucket) {
  const reasons: string[] = [];
  if (TOKEN_FIELDS.some(field => (a[field] ?? 0) !== (b[field] ?? 0))) reasons.push('tokens');
  if (a.reported_cost_usd !== b.reported_cost_usd) reasons.push('reported_cost');
  if (!isDeepStrictEqual(a.token_quality, b.token_quality)) reasons.push('quality');
  if ((a.conversation_count ?? 0) !== (b.conversation_count ?? 0) || !isDeepStrictEqual(a.local_metrics, b.local_metrics)) reasons.push('metrics');
  // An absent list and [] both lack evidence. Explicit null is an invalid fact.
  const { pricing_requests: oldRequests = [] } = a;
  const { pricing_requests: newRequests = [] } = b;
  if (!isDeepStrictEqual(oldRequests, newRequests) || !isDeepStrictEqual(a.snapshot, b.snapshot)) reasons.push('evidence');
  if (a.total_tokens !== b.total_tokens && !reasons.includes('tokens')) reasons.push('stored_total');
  return reasons;
}

type Audit = ReturnType<typeof summarize>;
function summarize(rows: QueueBucket[], issues: ReturnType<typeof diagnostics>) {
  const byKind: Record<UsageEvent['kind'], number> = { aggregate: 0, request: 0, delta: 0, compaction: 0, ledger: 0 };
  const seen = new Map<string, string>(), accounts = new Map<string, number>();
  let withSessionTokens = 0, withAccountTokens = 0, events = 0;
  for (const row of rows) {
    const split = usageEventsForBucket(row);
    for (const issue of split.issues) issues.add({ ...issue, bucketKey: bucketKey(row) });
    for (const event of split.events) {
      events++;
      byKind[event.kind] += event.tokens;
      if (event.sessionRef) withSessionTokens += event.tokens;
      if (event.accountRef) {
        withAccountTokens += event.tokens;
        accounts.set(event.accountRef, (accounts.get(event.accountRef) ?? 0) + event.tokens);
      }
      if (event.evidenceRef) {
        const id = event.source + ':' + event.evidenceRef, other = seen.get(id);
        if (other && other !== event.bucketKey) issues.add({ code: 'duplicate_across_buckets', bucketKey: event.bucketKey, otherBucketKey: other, evidenceRef: event.evidenceRef });
        else seen.set(id, event.bucketKey);
      }
    }
  }
  const summary = usageReportTotals(rows);
  return {
    summary, pricingFingerprint: getPricingFingerprint(), buckets: rows.length, events,
    attribution: { byKind, withSessionTokens, withAccountTokens, unknownAccountTokens: summary.tokens - withAccountTokens,
      unknownSessionTokens: summary.tokens - withSessionTokens, accounts: [...accounts].map(([accountRef, tokens]) => ({ accountRef, tokens })) },
  };
}

async function collect(dir: string, query: UsageHistoryQuery, now: Date, snapshot: Awaited<ReturnType<typeof stamps>>) {
  const config = await readUsageConfig(dir);
  const recovered = await readRecoveryRows(dir);
  const issues = diagnostics();
  const base = new Map<string, QueueBucket>();
  const storage = { files: snapshot.months.length, rows: 0, replacements: 0, pending: snapshot.pending, recovered: 0 };
  const readMonths = async (take: (row: QueueBucket, location: Location) => void, inspect: boolean) => {
    for (const month of snapshot.months) {
      const file = 'queue/' + month + '.jsonl';
      await visitJsonlFile(join(dir, file), (row, line) => {
        if (!validBucketCounts(row)) {
          if (inspect) issues.add({ code: 'invalid_bucket', file, line });
          return;
        }
        if (inspect && month !== monthFromHourStart(row.hour_start)) issues.add({ code: 'misfiled_month', file, line });
        take(row, { file, line });
      }, (code, line) => { if (inspect) issues.add({ code, file, line }); });
    }
  };
  await readMonths(row => {
    const key = bucketKey(row);
    storage.rows++;
    if (base.has(key)) storage.replacements++;
    base.set(key, row);
  }, true);
  let pending: QueueBucket[] = [];
  if (snapshot.pending) {
    try {
      const batch = await readPendingBatch(join(dir, PENDING_BATCH));
      pending = batch.rows;
      await pendingCursorStaged(dir, batch);
    } catch (error) {
      if (error instanceof PendingUsageError) {
        issues.add({ code: error.part === 'batch' ? 'invalid_pending_batch' : 'invalid_pending_cursors', file: PENDING_BATCH });
      } else if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        issues.add({ code: 'invalid_pending_cursors', file: PENDING_BATCH });
      } else throw error;
    }
    for (const row of pending) base.set(bucketKey(row), row);
  }
  const active = activeRecoveryRows(base.values(), recovered);
  storage.recovered = active.length;
  const since = recoveryFloor(config.collectSince, recovered);
  const floor = Date.parse(since);
  const merged = active.length ? mergeRecoveryRows([...base.values()], active) : [...base.values()];
  if (query.all && [query.fromDate, query.toDate, query.fromTime, query.toTime, query.days].some(value => value !== undefined)) {
    throw new Error('USAGE_HISTORY_RANGE_CONFLICT');
  }
  const selection = query.all ? { ...query, fromDate: localDateAndHour(since).date, toDate: localDateNow(undefined, now) } : query;
  const { selected, scope } = selectUsageBuckets(merged.filter(row => Date.parse(row.hour_start) >= floor), selection,
    { collectSince: since, snapshot: 'persisted', lastSyncAt: config.lastSyncAt, now });
  // Recovery merges only accepted facts. Retain diagnostics for discarded base evidence.
  if (active.length) {
    const keys = new Set(active.map(bucketKey));
    for (const row of selected) {
      const key = bucketKey(row), original = keys.has(key) && base.get(key);
      if (original) {
        for (const issue of usageEventsForBucket(original).issues) {
          if (issue.code === 'invalid_metrics' || issue.code === 'invalid_quality' || 'index' in issue) issues.add({ ...issue, bucketKey: key });
        }
      }
    }
  }
  // Re-read only when tracing. Keep revision history for the requested page, not every bucket.
  async function revisions(page: QueueBucket[]) {
    const result = new Map(page.map(row => [bucketKey(row), [] as UsageRevision[]]));
    const last = new Map<string, QueueBucket>();
    const record = (row: QueueBucket, location: Location, origin?: 'pending' | 'recovery') => {
      const key = bucketKey(row), list = result.get(key);
      if (!list) return;
      const previous = last.get(key);
      if (origin === 'recovery') {
        // Each verified recovery entry is one positive request, after all absolute revisions.
        const prior = list.at(-1);
        const deltaTokens = computeTokens(row);
        const mixed = prior?.kind !== 'recovery' && previous && previous.token_quality !== mergeTokenQuality(previous.token_quality, row.token_quality);
        const changes = prior ? ['tokens', ...(mixed ? ['quality'] : []), 'metrics', 'evidence'] : ['added'];
        list.push({ ...location, kind: origin, tokens: (prior?.tokens ?? 0) + deltaTokens, deltaTokens, changes });
        return;
      }
      const tokens = computeTokens(row), deltaTokens = tokens - (previous ? computeTokens(previous) : 0);
      const changes = previous ? changedFields(previous, row) : ['added'];
      list.push({ ...location, kind: origin ?? (!previous ? 'initial' : changes.length ? 'replacement' : 'repeated'), tokens, deltaTokens, changes,
        ...(row.snapshot && validSnapshot(row) ? { snapshot: row.snapshot } : {}) });
      last.set(key, row);
    };
    if (page.length) {
      await readMonths(record, false);
      pending.forEach((row, index) => record(row, { file: PENDING_BATCH, line: index + 1 }, 'pending'));
      const included = new Set(active);
      recovered.forEach((row, index) => { if (included.has(row)) record(row, { file: RECOVERY_FILE, line: index + 1 }, 'recovery'); });
    }
    return result;
  }
  return { selected, scope, storage, issues, revisions };
}

type Collected = Awaited<ReturnType<typeof collect>>;
type Overview = Audit & Collected['scope'] & {
  schemaVersion: 1; storage: Collected['storage']; complete: boolean; issues: ReturnType<Collected['issues']['report']>;
};

/** Pin all files participating in the read. Concurrent collection retries the entire projection, never installs pending cursors. */
async function readStable<T>(dir: string, query: UsageHistoryQuery, now: Date, page: Page | null,
  project: (audit: Overview, rows: QueueBucket[], revisions: Map<string, UsageRevision[]>) => T): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await stamps(dir);
    try {
      const input = await collect(dir, query, now, before);
      const { selected, scope, issues, storage } = input;
      const revisions = page ? await input.revisions(selected.slice(page.offset, page.offset + page.limit)) : new Map<string, UsageRevision[]>();
      const output = withPersistedPricing(dir, warnings => {
        for (const code of warnings) issues.add({ code });
        const audit = summarize(selected, issues);
        const report = issues.report();
        const complete = !report.counts.invalid_bucket && !report.counts.invalid_json && !report.counts.invalid_encoding
          && !report.counts.invalid_pending_batch && !report.counts.invalid_pending_cursors
          && !report.counts.invalid_manual_pricing && !report.counts.invalid_overlay && !report.counts.misfiled_month;
        return project({ schemaVersion: 1, ...scope, ...audit, storage, complete, issues: report }, selected, revisions);
      });
      if (isDeepStrictEqual(before, await stamps(dir))) return output;
    } catch (error) {
      if (isDeepStrictEqual(before, await stamps(dir))) throw error;
    }
  }
  throw new Error('USAGE_SNAPSHOT_CHANGED');
}

export function readUsageAudit(dir: string, query: UsageHistoryQuery = {}, options: { now?: Date } = {}) {
  return readStable(dir, query, options.now ?? new Date(), null, report => report);
}

export async function readUsageTrace(dir: string, query: UsageHistoryQuery = {}, options: UsageHistoryPage = {}) {
  const page = paging(options);
  return readStable(dir, query, options.now ?? new Date(), page, (report, rows, revisions) => ({
    ...report, pagination: { ...page, total: rows.length },
    records: rows.slice(page.offset, page.offset + page.limit).map(row => ({
      key: bucketKey(row), ...usageEventsForBucket(row), cost: explainRowCost(row), revisions: revisions.get(bucketKey(row))!,
    })),
  }));
}

function value(row: QueueBucket | undefined, cost?: RowCostExplanation) {
  if (!row) return null;
  cost ??= explainRowCost(row);
  return { tokens: cost.tokens, costUsd: cost.costUsd, unpricedTokens: cost.unpricedTokens, costKind: cost.costKind,
    matchedModel: cost.matchedModel, ...Object.fromEntries(TOKEN_FIELDS.map(key => [key, row[key] ?? 0])) };
}
function pricingChanged(before: RowCostExplanation, after: RowCostExplanation) {
  return before.costUsd !== after.costUsd || before.unpricedTokens !== after.unpricedTokens || before.costKind !== after.costKind
    || before.matchedModel !== after.matchedModel || before.matchMethod !== after.matchMethod || !isDeepStrictEqual(before.items, after.items);
}

export async function compareUsageHistory(previous: string, current: string, query: UsageHistoryQuery = {}, options: UsageHistoryPage = {}) {
  const page = paging(options), now = options.now ?? new Date();
  const before = await readStable(previous, query, now, null, (report, rows) => ({ report, rows, pricing: getPricingSnapshot() }));
  return readStable(current, query, now, null, (after, rows) => {
    const entries = new Map<string, QueueBucket>();
    for (const row of rows) entries.set(bucketKey(row), row);
    const reprice = after.pricingFingerprint !== before.report.pricingFingerprint;
    const changes: Array<{ key: string; source: string; collector: string | null; model: string; project: string; hourStart: string;
      reasons: string[]; before: ReturnType<typeof value>; after: ReturnType<typeof value>; deltaTokens: number; deltaKnownCostUsd: number }> = [];
    let total = 0;
    function compare(key: string, old?: QueueBucket, row?: QueueBucket, priorCost?: RowCostExplanation) {
      const reasons = !old ? ['added'] : !row ? ['removed'] : changedFields(old, row);
      if (old && row && priorCost && pricingChanged(priorCost, explainRowCost(old))) reasons.push('pricing');
      if (!reasons.length) return;
      total++;
      if (total <= page.offset || changes.length >= page.limit) return;
      const a = value(old, priorCost), b = value(row), item = row ?? old!;
      changes.push({ key, source: item.source, collector: item.collector ?? null, model: item.model, project: item.project, hourStart: item.hour_start,
        reasons, before: a, after: b, deltaTokens: (b?.tokens ?? 0) - (a?.tokens ?? 0), deltaKnownCostUsd: roundCostUsd((b?.costUsd ?? 0) - (a?.costUsd ?? 0)) });
    }
    // Keep at most one block of old price explanations. Most comparisons share a price table and only need the visible page.
    for (let index = 0; index < before.rows.length; index += 4096) {
      const block = before.rows.slice(index, index + 4096);
      const prices = reprice ? projectPricingSnapshot(before.pricing, () => block.map(explainRowCost)) : undefined;
      block.forEach((old, i) => {
        const key = bucketKey(old);
        compare(key, old, entries.get(key), prices?.[i]);
        entries.delete(key);
      });
    }
    for (const [key, row] of entries) compare(key, undefined, row);
    const a = before.report.summary, b = after.summary;
    return { schemaVersion: 1 as const, before: before.report, after,
      delta: { tokens: b.tokens - a.tokens, knownCostUsd: roundCostUsd(b.knownCostUsd - a.knownCostUsd),
        unpricedTokens: b.costExplanation.unpricedTokens - a.costExplanation.unpricedTokens },
      pagination: { ...page, total }, changes };
  });
}
