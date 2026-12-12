import { createHash } from 'node:crypto';

/** v1.1.3 hashed the two raw usage objects, without sorting or a response id. */
export function releaseReplayKey(info: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify([info.total_token_usage, info.last_token_usage])).digest('hex');
}

function usageFields(value: unknown) {
  if (!value || typeof value !== 'object') return null;
  return Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

export function replayKey(info: Record<string, unknown>, timestamp?: string | null): string {
  // Two branches can independently reach identical totals. Legacy last-only
  // rollouts rewrite clocks on fork, so retain their prefix-only fallback.
  const time = timestamp ? Date.parse(timestamp) : NaN;
  const identity = info.response_id ?? (info.total_token_usage && Number.isFinite(time) ? time : null);
  return createHash('sha256').update(JSON.stringify([
    identity, usageFields(info.total_token_usage), usageFields(info.last_token_usage),
  ])).digest('hex');
}

/** A fork can copy a suffix of the parent's history. Stop at its first new record. */
export function inheritedPrefix(child: readonly (string | undefined)[], parent: readonly (string | undefined)[]): number {
  let longest = 0;
  for (let start = 0; start < parent.length && longest < child.length; start++) {
    let length = 0;
    while (child[length] && child[length] === parent[start + length]) length++;
    longest = Math.max(longest, length);
  }
  return longest;
}
