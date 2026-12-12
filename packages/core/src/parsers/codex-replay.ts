import { createHash } from 'node:crypto';

export function replayKey(info: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify([info.total_token_usage, info.last_token_usage])).digest('hex');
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
