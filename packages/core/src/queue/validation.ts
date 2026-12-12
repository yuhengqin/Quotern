import { TOKEN_FIELDS } from '../pricing/request-pricing.js';
import type { QueueBucket } from '../types.js';

const amount = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const time = (value: unknown) => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));

/** 旧队列可缺推理、总量和对话数。修复时不会凭空补请求数或价格。 */
export function validStoredBucket(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const row = value as QueueBucket;
  return time(row.hour_start) && typeof row.source === 'string' && typeof row.project === 'string'
    && typeof row.model === 'string' && (row.collector === undefined || typeof row.collector === 'string')
    && TOKEN_FIELDS.every(field => field === 'reasoning_output_tokens' && row[field] === undefined || amount(row[field]))
    && [row.total_tokens, row.conversation_count, row.reported_cost_usd].every(n => n === undefined || amount(n))
    && (row.pricing_requests === undefined || Array.isArray(row.pricing_requests) && row.pricing_requests.every(fact =>
      fact && typeof fact.id === 'string' && time(fact.timestamp) && TOKEN_FIELDS.every(field => amount(fact[field]))));
}
