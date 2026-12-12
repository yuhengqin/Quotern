import { isUsageRef, TOKEN_FIELDS, validRequestFact } from '../pricing/request-pricing.js';
import { validLocalEvidence } from '../local-metrics.js';
import { validTokenQuality } from '../token-quality.js';
import type { QueueBucket } from '../types.js';

const amount = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const time = (value: unknown) => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));

/** 旧队列可缺推理、总量和对话数。修复时不会凭空补请求数或价格。 */
export function validBucketCounts(value: unknown): value is QueueBucket {
  if (!value || typeof value !== 'object') return false;
  const row = value as QueueBucket;
  return time(row.hour_start) && typeof row.source === 'string' && typeof row.project === 'string'
    && typeof row.model === 'string' && (row.collector === undefined || typeof row.collector === 'string')
    && TOKEN_FIELDS.every(field => field === 'reasoning_output_tokens' && row[field] === undefined || amount(row[field]))
    && [row.total_tokens, row.conversation_count, row.reported_cost_usd].every(n => n === undefined || amount(n));
}

export function validSnapshot(row: QueueBucket): boolean {
  const proof = row.snapshot;
  if (proof === undefined) return true;
  if (!proof || typeof proof !== 'object' || Object.keys(proof).some(key => key !== 'basis' && key !== 'accountRef')) return false;
  if (proof.accountRef !== undefined && (!isUsageRef(proof.accountRef) ||
    !(proof.basis === 'cursor-export' || proof.basis === 'trae-api' && row.collector === 'trae-global-api'))) return false;
  switch (proof.basis) {
    case 'cursor-export': return row.source === 'cursor';
    case 'trae-api':
    case 'trae-local-day': return row.source === 'trae' && ['trae-global-api', 'trae-ide', ''].includes(row.collector ?? '');
    case 'codex-replay': return row.source === 'codex' && !row.collector;
    case 'zcode-rescan': return row.source === 'zcode' && row.collector === 'zcode';
    default: return false;
  }
}

export function validStoredBucket(value: unknown): boolean {
  return validBucketCounts(value) && validSnapshot(value)
    && (value.token_quality === undefined || validTokenQuality(value.token_quality))
    && (value.local_metrics === undefined || validLocalEvidence(value.local_metrics))
    && (value.pricing_requests === undefined || Array.isArray(value.pricing_requests) && value.pricing_requests.every(validRequestFact));
}
