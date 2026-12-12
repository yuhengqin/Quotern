import { bucketKey } from './keys.js';
import { mergeLocalEvidence, localEvidence } from '../local-metrics.js';
import { mergeTokenQuality } from '../token-quality.js';
import { mergePricingRequests, TOKEN_FIELDS, validRequestFact, type RequestPricingFact } from '../pricing/request-pricing.js';
import type { QueueBucket } from '../types.js';

export const UNKNOWN_MODEL = 'unknown';

export function unknownAlignGroupKey(row: {
  source: string;
  project: string;
  hour_start: string;
  collector?: string;
}): string {
  return bucketKey({ ...row, model: '' });
}

function addBucketTotals(a: QueueBucket, b: QueueBucket): QueueBucket {
  return {
    ...a,
    ...(a.pricing_requests?.length || b.pricing_requests?.length ? { pricing_requests: mergePricingRequests(a.pricing_requests, b.pricing_requests) } : {}),
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    cached_input_tokens: a.cached_input_tokens + b.cached_input_tokens,
    cache_creation_input_tokens:
      a.cache_creation_input_tokens + b.cache_creation_input_tokens,
    reasoning_output_tokens:
      a.reasoning_output_tokens + b.reasoning_output_tokens,
    total_tokens: a.total_tokens + b.total_tokens,
    conversation_count: a.conversation_count + b.conversation_count,
    ...(a.local_metrics || b.local_metrics
      ? { local_metrics: mergeLocalEvidence(a.local_metrics, b.local_metrics) }
      : {}),
    ...(a.token_quality || b.token_quality
      ? { token_quality: mergeTokenQuality(a.token_quality, b.token_quality) }
      : {}),
    ...(a.reported_cost_usd != null || b.reported_cost_usd != null
      ? {
          reported_cost_usd:
            (a.reported_cost_usd ?? 0) + (b.reported_cost_usd ?? 0),
        }
      : {}),
  };
}

export function zeroBucket(row: QueueBucket): QueueBucket {
  return {
    ...row,
    pricing_requests: undefined,
    input_tokens: 0,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
    conversation_count: 0,
    ...(row.local_metrics ? { local_metrics: localEvidence(0) } : {}),
    ...(row.reported_cost_usd != null ? { reported_cost_usd: 0 } : {}),
  };
}

function pickDominant(known: QueueBucket[]): QueueBucket {
  let dominant = known[0]!;
  for (const row of known) {
    if (
      row.total_tokens > dominant.total_tokens ||
      (row.total_tokens === dominant.total_tokens && row.model < dominant.model)
    ) {
      dominant = row;
    }
  }
  return dominant;
}

export function collectCodexDominantModels(
  buckets: QueueBucket[],
): { hourStart: string; model: string }[] {
  const byHour = new Map<string, Map<string, number>>();
  for (const row of buckets) {
    if (row.source !== 'codex' || row.model === UNKNOWN_MODEL) continue;
    let models = byHour.get(row.hour_start);
    if (!models) {
      models = new Map();
      byHour.set(row.hour_start, models);
    }
    models.set(row.model, (models.get(row.model) ?? 0) + row.total_tokens);
  }

  const dominants: { hourStart: string; model: string }[] = [];
  for (const [hourStart, models] of byHour.entries()) {
    let model: string | null = null;
    let total = -1;
    for (const [name, tokens] of models.entries()) {
      if (model == null || tokens > total || (tokens === total && name < model)) {
        model = name;
        total = tokens;
      }
    }
    if (model) dominants.push({ hourStart, model });
  }
  return dominants;
}

export function findNearestCodexModel(
  hourStart: string,
  dominants: { hourStart: string; model: string }[],
): string | null {
  const target = Date.parse(hourStart);
  if (!Number.isFinite(target) || dominants.length === 0) return null;

  let best: { diff: number; time: number; model: string } | null = null;
  for (const entry of dominants) {
    const candidate = Date.parse(entry.hourStart);
    if (!Number.isFinite(candidate)) continue;
    const diff = Math.abs(candidate - target);
    if (!best || diff < best.diff || (diff === best.diff && candidate < best.time)) {
      best = { diff, time: candidate, model: entry.model };
    }
  }
  return best?.model ?? null;
}

function retargetUnknown(
  group: QueueBucket[],
  unknownRows: QueueBucket[],
  target: QueueBucket,
  retractUnknown: boolean,
): QueueBucket[] {
  let unknownSum: QueueBucket | null = null;
  for (const row of unknownRows) {
    unknownSum = unknownSum ? addBucketTotals(unknownSum, row) : { ...row };
  }
  if (!unknownSum) return group;

  const out: QueueBucket[] = [];
  let mergedTarget = false;
  for (const row of group) {
    if (row.model === UNKNOWN_MODEL) {
      if (retractUnknown) out.push(zeroBucket(row));
      continue;
    }
    if (row === target) {
      out.push(addBucketTotals(row, unknownSum));
      mergedTarget = true;
      continue;
    }
    out.push(row);
  }
  if (!mergedTarget) {
    out.push({
      ...unknownSum,
      model: target.model,
    });
  }
  return out;
}

/** A keyed Claude request can acquire a model on a later poll. Only move
 * that request's prior contribution, never the rest of the unknown bucket. */
function alignClaudeRequests(unknown: QueueBucket, known: QueueBucket[], retract: boolean): QueueBucket[] {
  const byId = new Map<string, { row: QueueBucket; index: number } | null>();
  const targets = known.map(row => ({ ...row, pricing_requests: row.pricing_requests?.slice() }));
  for (const row of targets) {
    row.pricing_requests?.forEach((fact, index) => {
      if (validRequestFact(fact)) byId.set(fact.id, byId.has(fact.id) ? null : { row, index });
    });
  }
  const remaining = { ...unknown };
  const unmatched: RequestPricingFact[] = [];
  for (const fact of unknown.pricing_requests!) {
    const hit = validRequestFact(fact) && byId.get(fact.id);
    if (!hit) { unmatched.push(fact); continue; }
    const { row, index } = hit;
    const named = row.pricing_requests![index]!;
    // Pre-upgrade cursors lack the model. In that case the unknown fragment
    // can itself be the new delta, carrying the larger cumulative snapshot.
    const unknownIsDelta = TOKEN_FIELDS.some(key => fact[key] > named[key]) || unknown.total_tokens === 0;
    const parts = TOKEN_FIELDS.map(key => fact[key] - (unknownIsDelta ? named[key] : 0));
    if (fact.timestamp !== named.timestamp || parts.some((amount, i) => amount < 0 || amount > (remaining[TOKEN_FIELDS[i]!] ?? 0))
      || parts.reduce((sum, n) => sum + n, 0) > remaining.total_tokens
      || (!unknownIsDelta && TOKEN_FIELDS.some(key => named[key] - fact[key] > (row[key] ?? 0)))) {
      unmatched.push(fact);
      continue;
    }
    byId.delete(fact.id);
    if (unknownIsDelta) row.pricing_requests![index] = fact;
    for (const [i, key] of TOKEN_FIELDS.entries()) {
      const amount = parts[i]!;
      if (!amount) continue;
      remaining[key] -= amount;
      remaining.total_tokens -= amount;
      row[key] += amount;
      row.total_tokens += amount;
    }
    if (!unknownIsDelta && remaining.conversation_count > 0) {
      remaining.conversation_count--;
      row.conversation_count++;
      if (remaining.local_metrics && remaining.local_metrics.requestCount > 0) {
        remaining.local_metrics = { ...remaining.local_metrics, requestCount: remaining.local_metrics.requestCount - 1 };
        row.local_metrics = mergeLocalEvidence(row.local_metrics, { ...remaining.local_metrics, requestCount: 1 });
      }
    }
  }
  remaining.pricing_requests = unmatched.length ? unmatched : undefined;
  if (remaining.total_tokens || remaining.conversation_count || unmatched.length) return [...targets, remaining];
  return retract ? [...targets, zeroBucket(remaining)] : targets;
}

/**
 * Same-hour unknown → dominant known model (if any). Every Code hours that
 * only have unknown borrow the nearest Codex hour's dominant model.
 *
 * `retractUnknown` keeps a zeroed unknown row so append-only queue latest-wins
 * can hide a previously written unknown bucket.
 * `contextBuckets` supplies Codex hours when aligning Every Code in isolation.
 */
export function alignUnknownIntoDominant(
  buckets: QueueBucket[],
  options?: { retractUnknown?: boolean; contextBuckets?: QueueBucket[] },
): QueueBucket[] {
  const retractUnknown = options?.retractUnknown === true;
  const codexDominants = collectCodexDominantModels(
    options?.contextBuckets ?? buckets,
  );

  const groups = new Map<string, QueueBucket[]>();
  for (const bucket of buckets) {
    const key = unknownAlignGroupKey(bucket);
    const list = groups.get(key);
    if (list) list.push(bucket);
    else groups.set(key, [bucket]);
  }

  const out: QueueBucket[] = [];
  for (const group of groups.values()) {
    const unknownRows = group.filter((row) => row.model === UNKNOWN_MODEL);
    const knownRows = group.filter((row) => row.model !== UNKNOWN_MODEL);
    const unknown = unknownRows[0];
    if (unknown?.source === 'claude' && unknownRows.length === 1 && unknown.pricing_requests?.length && knownRows.length) {
      out.push(...alignClaudeRequests(unknown, knownRows, retractUnknown));
      continue;
    }
    const unknownHasUsage = unknownRows.some(
      (row) => row.total_tokens > 0 || row.conversation_count > 0,
    );

    // Ledger adjustments need the exact key of the provisional amount.
    if (!unknownHasUsage || group[0]?.collector === 'codex-ledger') {
      out.push(...group);
      continue;
    }

    if (knownRows.length > 0) {
      out.push(...retargetUnknown(group, unknownRows, pickDominant(knownRows), retractUnknown));
      continue;
    }

    const source = group[0]?.source;
    const hourStart = group[0]?.hour_start;
    if (source === 'every-code' && hourStart) {
      const nearest = findNearestCodexModel(hourStart, codexDominants);
      if (nearest) {
        const target: QueueBucket = { ...unknownRows[0]!, model: nearest };
        out.push(...retargetUnknown(group, unknownRows, target, retractUnknown));
        continue;
      }
    }

    out.push(...group);
  }
  return out;
}
