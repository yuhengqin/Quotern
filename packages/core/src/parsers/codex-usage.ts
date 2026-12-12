import type { TokenTotals } from '../types.js';
import { computeTotalTokens } from './shared.js';

export interface TokenUsage {
  input_tokens?: number;
  output_tokens?: number;
  cached_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_write_input_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

export function normalizeCacheWriteAlias(usage: TokenUsage | undefined): TokenUsage | undefined {
  // Codex includes cache writes in gross input; keep the normalized buckets disjoint.
  return usage && usage.cache_creation_input_tokens == null && usage.cache_write_input_tokens != null
    ? {
        ...usage,
        input_tokens: Math.max(0, (usage.input_tokens ?? 0) - Math.max(0, usage.cache_write_input_tokens)),
        cache_creation_input_tokens: usage.cache_write_input_tokens,
      }
    : usage;
}

export function codexTokenParts(u: TokenUsage) {
  const cached = Math.max(0, u.cached_input_tokens ?? u.cache_read_input_tokens ?? 0);
  const reasoning = Math.max(0, u.reasoning_output_tokens ?? 0);
  const input = Math.max(0, (u.input_tokens ?? 0) - cached);
  const output = Math.max(0, (u.output_tokens ?? 0) - reasoning);
  const cacheCreation = Math.max(0, u.cache_creation_input_tokens ?? 0);
  return {
    input_tokens: input,
    output_tokens: output,
    cached_input_tokens: cached,
    cache_creation_input_tokens: cacheCreation,
    reasoning_output_tokens: reasoning,
  };
}

export function normalizeCodexUsage(u: TokenUsage): TokenTotals | null {
  const totals = codexTokenParts(u);
  const total = computeTotalTokens(totals);
  if (total === 0) return null;
  return { ...totals, total_tokens: total, conversation_count: 1, token_quality: 'recorded' };
}

export function pickCodexDelta(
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

// Keep this wire format stable. Incremental cursors retain the previous snapshot.
export function codexUsageSnapshot(total: TokenUsage | undefined, model: string): string | undefined {
  if (!total) return undefined;
  return [
    total.input_tokens, total.cached_input_tokens ?? total.cache_read_input_tokens,
    total.cache_creation_input_tokens, total.output_tokens, total.reasoning_output_tokens, total.total_tokens,
  ].map(value => value ?? 0).join('|') + ':' + model;
}

export function codexEventKey(sessionId: string, ordinal: number): string {
  return `${sessionId}:event:${ordinal}`;
}
