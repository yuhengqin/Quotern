/** Retain unchanged chart inputs when a successful refresh rebuilds the view. */
export function stabilizeDashboardData<T extends object>(previous: T, next: T): T {
  if (previous === next) return next;
  const keys = Object.keys(next) as Array<keyof T>;
  let reusedAll = Object.keys(previous).length === keys.length;
  const merged = { ...next };
  for (const key of keys) {
    if (Object.hasOwn(previous, key) && deepEqualJson(previous[key], next[key])) {
      merged[key] = previous[key];
    } else {
      reusedAll = false;
    }
  }
  return reusedAll ? previous : merged;
}

/** Structural equality for JSON-like data (plain objects, arrays, primitives). */
function deepEqualJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (!deepEqualJson(a[index], b[index])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  if (aKeys.length !== Object.keys(bRecord).length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bRecord, key)) return false;
    if (!deepEqualJson(aRecord[key], bRecord[key])) return false;
  }
  return true;
}
