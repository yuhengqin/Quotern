import { TOKEN_FIELDS } from '../pricing/request-pricing.js';
import type { TokenTotals } from '../types.js';
import { computeTotalTokens } from './shared.js';

/** A replayed prefix of a streaming message must not lower its billed counters. */
export function streamSnapshot(next: TokenTotals, previous?: TokenTotals): TokenTotals {
  if (!previous) return next;
  const snapshot = { ...next };
  for (const key of TOKEN_FIELDS) snapshot[key] = Math.max(next[key], previous[key] ?? 0);
  snapshot.total_tokens = computeTotalTokens(snapshot);
  return snapshot;
}

export function streamDelta(snapshot: TokenTotals, previous?: TokenTotals): TokenTotals | null {
  if (!previous) return snapshot.total_tokens > 0 ? snapshot : null;
  const delta = { ...snapshot, conversation_count: 0 };
  for (const key of TOKEN_FIELDS) delta[key] -= previous[key] ?? 0;
  delta.total_tokens = computeTotalTokens(delta);
  if (!delta.total_tokens) return null;
  if (delta.local_metrics) delta.local_metrics = { ...delta.local_metrics, requestCount: 0 };
  return delta;
}

// Message IDs are external data. Even "__proto__" must round-trip as an ordinary JSON key.
export function saveStreamSnapshot<T extends TokenTotals>(seen: Record<string, T>, id: string, value: T): void {
  Object.defineProperty(seen, id, { value, writable: true, enumerable: true, configurable: true });
}
