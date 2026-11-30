import { mergeLocalMetrics, type LocalUsageMetrics } from 'quotern-core/local-metrics';

/** A known subset must never be presented as the complete token breakdown. */
export function mergeCompleteLocalMetrics(
  parts: readonly (LocalUsageMetrics | undefined)[],
): LocalUsageMetrics | undefined {
  const known = parts.filter((part) => part !== undefined);
  return known.length > 0 && known.length === parts.length
    ? mergeLocalMetrics(known)
    : undefined;
}

/**
 * Sum request counts. `undefined` parts are skipped; any `null` poisons the total.
 */
export function mergeRequestCount(
  a: number | null | undefined,
  b: number | null | undefined,
): number | null | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  if (a === null || b === null) return null;
  return a + b;
}

/** Sum known request evidence; skips undefined. */
export function mergeKnownRequestCount(
  a: number | undefined,
  b: number | undefined,
): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a + b;
}
