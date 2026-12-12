import { computeTotalTokens } from './shared.js';
import type { TokenTotals } from '../types.js';

function count(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** Pi and OMP both include reasoning in output, unlike OpenCode's stored message. */
export function normalizePiUsage(usage: Record<string, unknown>): Omit<TokenTotals, 'conversation_count'> {
  const output = count(usage.output);
  const reasoning = Math.min(output, count(usage.reasoningTokens ?? usage.reasoning));
  const cache = usage.cache as Record<string, unknown> | undefined;
  const parts = {
    input_tokens: count(usage.input),
    output_tokens: output - reasoning,
    cached_input_tokens: count(usage.cacheRead ?? cache?.read),
    cache_creation_input_tokens: count(usage.cacheWrite ?? cache?.write),
    reasoning_output_tokens: reasoning,
  };
  // OMP can include additional provider-side orchestration in totalTokens.
  return { ...parts, total_tokens: Math.max(count(usage.totalTokens), computeTotalTokens(parts)) };
}
