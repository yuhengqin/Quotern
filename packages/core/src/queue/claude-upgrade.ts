import { localEvidence } from '../local-metrics.js';
import { TOKEN_FIELDS, type RequestPricingFact, type TokenParts } from '../pricing/request-pricing.js';
import type { QueueBucket } from '../types.js';
import { unknownAlignGroupKey } from './align-unknown.js';
import { validStoredBucket } from './validation.js';

export interface ClaudeUpgrade {
  source: 'claude';
  project: string;
  collector: string;
  hour_start: string;
  model: string;
  previous: RequestPricingFact;
  checkpoints: TokenParts[];
  corrected: RequestPricingFact;
}

export function sameParts(a: TokenParts, b: TokenParts): boolean {
  return TOKEN_FIELDS.every(key => a[key] === b[key]);
}

type Hit = { row: QueueBucket; fact: RequestPricingFact };
type Contribution = { parts: TokenParts; requests: number };

/** A legacy split write put the first snapshot in one model and only the
 * increase in another, but attached a cumulative fact to both. */
function contributions(change: ClaudeUpgrade, hits: Hit[]): Map<QueueBucket, Contribution> | undefined {
  const { previous, checkpoints } = change;
  if (hits.length < 1 || hits.length > 2 || hits.some(({ fact }) =>
    fact.timestamp !== previous.timestamp || fact.sessionRef !== previous.sessionRef ||
    fact.accountRef !== previous.accountRef || fact.meterKind !== previous.meterKind || fact.serviceTier !== previous.serviceTier)) return;
  const prefix = (fact: RequestPricingFact) => checkpoints.some(snapshot => sameParts(snapshot, fact))
    && TOKEN_FIELDS.every(key => fact[key] <= previous[key]);
  if (hits.length === 1) {
    const { row, fact } = hits[0]!;
    // A later model sometimes inherited the earlier fact, but the bucket
    // still has to balance against the entire persisted high-water mark.
    if (!sameParts(fact, previous) && !(row.model === change.model && prefix(fact))) return;
    return new Map([[row, { parts: previous, requests: 1 }]]);
  }
  const first = hits.find(hit => !sameParts(hit.fact, previous));
  const last = hits.find(hit => sameParts(hit.fact, previous));
  if (!first || !last || !prefix(first.fact)) return;
  const delta = { ...previous };
  for (const key of TOKEN_FIELDS) delta[key] -= first.fact[key];
  return new Map([
    [first.row, { parts: first.fact, requests: 1 }],
    [last.row, { parts: delta, requests: 0 }],
  ]);
}

function totals(items: Contribution[]) {
  const sum = { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0, total_tokens: 0, conversation_count: 0 };
  for (const { parts, requests } of items) {
    for (const key of TOKEN_FIELDS) {
      sum[key] += parts[key];
      sum.total_tokens += parts[key];
    }
    sum.conversation_count += requests;
  }
  return sum;
}

/** Reconcile one project, collector and half-hour. Never use a dominant model
 * as evidence. Make no changes unless every affected old row balances exactly. */
function reconcileGroup(rows: QueueBucket[], changes: ClaudeUpgrade[]) {
  const byId = new Map(changes.map(change => [change.previous.id, change]));
  if (byId.size !== changes.length) return;
  const hits = new Map<string, Hit[]>();
  const models = new Set(changes.map(change => change.model));
  for (const row of rows) {
    if (!Array.isArray(row.pricing_requests)) continue;
    for (const fact of row.pricing_requests) {
      if (!byId.has(fact?.id)) continue;
      const list = hits.get(fact.id) ?? [];
      list.push({ row, fact });
      hits.set(fact.id, list);
      models.add(row.model);
    }
  }
  const affected = rows.filter(row => models.has(row.model));
  for (const row of affected) {
    if (!validStoredBucket(row) || row.reported_cost_usd !== undefined || row.token_quality !== 'recorded'
      || !row.local_metrics?.requestCountComplete || !row.local_metrics.cacheReadComplete || !row.local_metrics.cacheWriteComplete
      || new Set(row.pricing_requests?.map(fact => fact.id)).size !== (row.pricing_requests?.length ?? 0)) return;
  }
  const old = new Map<string, Map<QueueBucket, Contribution>>();
  for (const [id, change] of byId) {
    const parts = contributions(change, hits.get(id) ?? []);
    if (!parts) return;
    old.set(id, parts);
  }
  const output = new Map<string, RequestPricingFact[]>();
  const assigned = new Set<string>();
  for (const row of affected) {
    const facts = row.pricing_requests ?? [];
    const sum = totals(facts.map(fact => old.get(fact.id)?.get(row) ?? { parts: fact, requests: 1 }));
    if (!sameParts(row, sum) || sum.total_tokens !== row.total_tokens || sum.conversation_count !== row.conversation_count
      || sum.conversation_count !== row.local_metrics!.requestCount) return;
    const keep: RequestPricingFact[] = [];
    for (const fact of facts) {
      const change = byId.get(fact.id);
      if (!change) keep.push(fact);
      else if (change.model === row.model) {
        keep.push(change.corrected);
        assigned.add(fact.id);
      }
    }
    output.set(row.model, keep);
  }
  for (const change of changes) {
    if (assigned.has(change.previous.id)) continue;
    const list = output.get(change.model) ?? [];
    list.push(change.corrected);
    output.set(change.model, list);
  }
  const replacements: QueueBucket[] = [];
  for (const [model, facts] of output) {
    const before = affected.find(row => row.model === model);
    const amounts = totals(facts.map(parts => ({ parts, requests: 1 })));
    const metrics = before?.local_metrics ? { ...before.local_metrics, requestCount: facts.length } : localEvidence(facts.length);
    const row = { ...(before ?? affected[0]!), model, ...amounts, local_metrics: metrics, pricing_requests: facts.length ? facts : undefined };
    if (!before || !sameParts(row, before) || row.conversation_count !== before.conversation_count
      || JSON.stringify(row.pricing_requests) !== JSON.stringify(before.pricing_requests)) replacements.push(row);
  }
  return replacements;
}

export function reconcileClaudeUpgrades(rows: QueueBucket[], changes: ClaudeUpgrade[]) {
  const groups = new Map<string, { rows: QueueBucket[]; changes: ClaudeUpgrade[] }>();
  for (const change of changes) {
    const key = unknownAlignGroupKey(change);
    const group = groups.get(key) ?? { rows: [], changes: [] };
    group.changes.push(change);
    groups.set(key, group);
  }
  for (const row of rows) if (row.source === 'claude') groups.get(unknownAlignGroupKey(row))?.rows.push(row);
  const confirmed = new Set<ClaudeUpgrade>();
  const replacements: QueueBucket[] = [];
  for (const group of groups.values()) {
    const updated = reconcileGroup(group.rows, group.changes);
    if (!updated) continue;
    for (const change of group.changes) confirmed.add(change);
    replacements.push(...updated);
  }
  return { confirmed, replacements };
}
