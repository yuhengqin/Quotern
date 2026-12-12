import { validSnapshot } from './queue/validation.js';
import { createHash } from 'node:crypto';
import { bucketKey, toUtcHalfHourStart } from './queue/keys.js';
import { isUsageRef, partitionRequestEvidence, TOKEN_FIELDS, type RequestEvidenceIssue, type RequestPricingFact, type TokenParts } from './pricing/request-pricing.js';
import type { QueueBucket } from './types.js';
import { validLocalEvidence } from './local-metrics.js';
import { validTokenQuality, type TokenQuality } from './token-quality.js';

export { usageSessionReference } from './account-reference.js';

/** Disjoint contributions to the effective local bucket. Never infer identity from a project, date or current login. */
export interface UsageEvent {
  source: string;
  collector: string | null;
  model: string;
  project: string;
  bucketKey: string;
  hourStart: string;
  kind: 'request' | 'compaction' | 'delta' | 'ledger' | 'aggregate';
  timestamp: string | null;
  quality: TokenQuality | null;
  evidenceRef: string | null;
  requestRef: string | null;
  sessionRef: string | null;
  accountRef: string | null;
  tokens: number;
  parts: TokenParts;
  requestInputTokens?: number;
  serviceTier?: RequestPricingFact['serviceTier'];
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
}

export type UsageEventIssue = RequestEvidenceIssue
  | { code: 'invalid_metrics' | 'invalid_quality' | 'invalid_snapshot' }
  | { code: 'total_mismatch'; stored: number; calculated: number }
  | { code: 'session_conflict' | 'timestamp_mismatch'; evidenceRef: string };

function partsOf(row: TokenParts): TokenParts {
  return { input_tokens: row.input_tokens, output_tokens: row.output_tokens, cached_input_tokens: row.cached_input_tokens,
    cache_creation_input_tokens: row.cache_creation_input_tokens, reasoning_output_tokens: row.reasoning_output_tokens ?? 0 };
}
const amount = (row: TokenParts) => TOKEN_FIELDS.reduce((sum, key) => sum + (row[key] ?? 0), 0);

export function usageEventsForBucket(row: QueueBucket): { events: UsageEvent[]; issues: UsageEventIssue[] } {
  const events: UsageEvent[] = [], issues: UsageEventIssue[] = [];
  const snapshotValid = validSnapshot(row);
  if (!snapshotValid) issues.push({ code: 'invalid_snapshot' });
  const quality = validTokenQuality(row.token_quality) ? row.token_quality : null;
  if (row.token_quality !== undefined && !quality) issues.push({ code: 'invalid_quality' });
  if (row.local_metrics !== undefined && !validLocalEvidence(row.local_metrics)) issues.push({ code: 'invalid_metrics' });
  const common = { source: row.source, model: row.model, project: row.project, collector: row.collector ?? null,
    bucketKey: bucketKey(row), hourStart: row.hour_start, quality };
  const total = amount(row);
  if (row.total_tokens !== undefined && row.total_tokens !== total) issues.push({ code: 'total_mismatch', stored: row.total_tokens, calculated: total });
  const split = partitionRequestEvidence(row);
  for (const issue of split.issues) issues.push(issue);
  for (const fact of split.accepted) {
    const evidenceRef = isUsageRef(fact.id) ? fact.id : createHash('sha256').update(fact.id).digest('hex');
    const kind = fact.meterKind === 'compaction' ? 'compaction' : fact.requestInputTokens === undefined ? 'delta' : 'request';
    if (fact.sessionRef === null) issues.push({ code: 'session_conflict', evidenceRef });
    if (Date.parse(toUtcHalfHourStart(fact.timestamp)!) !== Date.parse(row.hour_start)) issues.push({ code: 'timestamp_mismatch', evidenceRef });
    events.push({ ...common, kind, timestamp: fact.timestamp, evidenceRef, requestRef: kind === 'delta' ? null : evidenceRef,
      sessionRef: fact.sessionRef ?? null, accountRef: fact.accountRef ?? null, parts: partsOf(fact), tokens: amount(fact),
      ...(fact.requestInputTokens === undefined ? {} : { requestInputTokens: fact.requestInputTokens }),
      ...(fact.serviceTier === undefined ? {} : { serviceTier: fact.serviceTier }),
      ...(fact.cacheWrite5mTokens === undefined ? {} : { cacheWrite5mTokens: fact.cacheWrite5mTokens }),
      ...(fact.cacheWrite1hTokens === undefined ? {} : { cacheWrite1hTokens: fact.cacheWrite1hTokens }) });
  }
  const tokens = amount(split.remainder);
  if (tokens || !events.length) events.push({ ...common, kind: row.collector === 'codex-ledger' || row.token_quality === 'ledger' ? 'ledger' : 'aggregate',
    evidenceRef: null, requestRef: null, sessionRef: null, accountRef: snapshotValid && tokens ? row.snapshot?.accountRef ?? null : null, timestamp: null, parts: split.remainder, tokens });
  return { events, issues };
}
