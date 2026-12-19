import { canonicalSubscriptionPlanLabel } from './subscription-plan.js';

export type KimiSubscriptionStatus =
  | 'ready'
  | 'custom-provider'
  | 'not-installed'
  | 'not-signed-in'
  | 'expired'
  | 'access-denied' | 'temporarily-unavailable';

export interface KimiRateLimitWindow {
  id: string;
  label: string;
  usedPercent: number;
  /** Unix timestamp in seconds. */
  resetsAt: number | null;
  periodSeconds?: number | null;
}

export interface KimiSubscriptionSnapshot {
  status: KimiSubscriptionStatus;
  source?: 'desktop' | 'code';
  planLabel: string | null;
  limits: KimiRateLimitWindow[];
  /** Unix timestamp in seconds. */
  fetchedAt: number | null;
  stale: boolean;
  message: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function boundedPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function resetAt(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? Math.floor(milliseconds / 1_000) : null;
}

function windowLabel(window: Record<string, unknown> | null, fallback: string): string {
  if (!window) return fallback;
  const duration = finiteNumber(window.duration);
  const unit = String(window.timeUnit ?? window.unit ?? '').toLowerCase();
  if (duration === null || duration <= 0) return fallback;
  if (unit.includes('minute')) return duration >= 60 && duration % 60 === 0
    ? `${duration / 60}h`
    : `${duration}m`;
  if (unit.includes('hour')) return `${duration}h`;
  if (unit.includes('day')) return `${duration}d`;
  if (unit.includes('week')) return `${duration * 7}d`;
  return fallback;
}

function windowSeconds(window: Record<string, unknown> | null): number | null {
  if (!window) return null;
  const duration = finiteNumber(window.duration);
  const unit = String(window.timeUnit ?? window.unit ?? '').toLowerCase();
  if (duration === null || duration <= 0) return null;
  const scale = unit.includes('minute') ? 60 : unit.includes('hour') ? 3600
    : unit.includes('day') ? 86400 : unit.includes('week') ? 7 * 86400 : null;
  return scale === null ? null : duration * scale;
}

function toWindow(
  value: unknown,
  fallback: string,
  window: Record<string, unknown> | null = null,
): KimiRateLimitWindow | null {
  const record = asRecord(value);
  if (!record) return null;
  const used = finiteNumber(record.used);
  const limit = finiteNumber(record.limit);
  if (used === null || limit === null || limit <= 0) return null;
  const label = typeof record.name === 'string' && record.name.trim()
    ? record.name.trim()
    : windowLabel(window, fallback);
  return {
    id: label.toLowerCase().replace(/\s+/g, '-'),
    label,
    usedPercent: boundedPercent(used / limit * 100),
    resetsAt: resetAt(record.resetTime ?? record.reset_at ?? record.resetAt),
    periodSeconds: windowSeconds(window),
  };
}

/** Normalize Kimi Code's official `/usages` response into tray-sized windows. */
export function mapKimiUsage(value: unknown): KimiRateLimitWindow[] {
  const root = asRecord(value);
  if (!root) return [];
  const payload = asRecord(root.data) ?? root;
  const limits: KimiRateLimitWindow[] = [];
  const usages = asRecord(payload.usages);
  for (const [key, label] of [
    ['limit_5h', '5h'], ['limit_7d', '7d'], ['limit_month_total', '月度共享额度'],
  ] as const) {
    const entry = asRecord(usages?.[key]);
    const ratio = finiteNumber(entry?.used_ratio);
    if (ratio !== null) limits.push({
      id: key,
      label,
      usedPercent: boundedPercent(ratio * 100),
      resetsAt: resetAt(entry?.reset_time),
      periodSeconds: key === 'limit_5h' ? 18000 : key === 'limit_7d' ? 604800 : 31 * 86400,
    });
  }
  const summary = toWindow(payload.usage, '7d', { duration: 1, unit: 'week' });
  if (summary) limits.push({ ...summary, id: 'weekly', label: '7d' });

  if (Array.isArray(payload.limits)) {
    for (const item of payload.limits) {
      const record = asRecord(item);
      if (!record) continue;
      const row = toWindow(record.detail ?? record, '额度', asRecord(record.window));
      if (row) limits.push(row);
    }
  }

  const selected = new Map<string, KimiRateLimitWindow>();
  for (const item of limits) {
    // A named limit can be a separate pool with the same reset cycle as the
    // account limit. Its period alone is not proof that the limits are equal.
    const key = item.label.toLowerCase();
    if (!selected.has(key)) selected.set(key, item);
  }
  return [...selected.values()]
    .sort((left, right) => (left.periodSeconds ?? Number.POSITIVE_INFINITY) - (right.periodSeconds ?? Number.POSITIVE_INFINITY))
    .slice(0, 3);
}

/** Code `/me` supplies its plan name; numeric tiers differ between domains. */
export function mapKimiCodePlan(value: unknown): string | null {
  const root = asRecord(value);
  const payload = asRecord(root?.data) ?? root;
  return canonicalSubscriptionPlanLabel(payload?.user_level_name);
}

export function kimiRemainingPercent(usedPercent: number): number {
  if (!Number.isFinite(usedPercent)) return 0;
  return Math.min(100, Math.max(0, 100 - usedPercent));
}

/** Desktop membership uses shared credits, not the Code-only 5h/7d windows. */
export function mapKimiDesktopSubscription(value: unknown): Pick<KimiSubscriptionSnapshot, 'planLabel' | 'limits'> {
  const root = asRecord(value);
  const goods = asRecord(asRecord(root?.subscription)?.goods);
  const level = goods?.membershipLevel ?? goods?.membership_level;
  const isFree = level === 10 || level === 12 || level === 'LEVEL_FREE' || level === 'LEVEL_FREE_FRESHMAN';
  const planLabel = isFree ? 'Free' : canonicalSubscriptionPlanLabel(goods?.title);
  const balance = Array.isArray(root?.balances)
    ? root.balances.map(asRecord).find((entry) => entry
      && (entry.feature === 'FEATURE_OMNI' || entry.feature === 100)
      && (entry.type === 'SUBSCRIPTION' || entry.type === 1))
    : null;
  // Protobuf JSON omits a scalar ratio when it equals zero. Only a matching
  // balance establishes that default; null/invalid values are still unknown.
  const ratio = !balance ? null : Object.hasOwn(balance, 'amountUsedRatio')
    ? finiteNumber(balance.amountUsedRatio)
    : Object.hasOwn(balance, 'amount_used_ratio') ? finiteNumber(balance.amount_used_ratio) : 0;
  return {
    planLabel,
    limits: ratio === null ? [] : [{
      id: 'subscription', label: '订阅额度',
      usedPercent: boundedPercent(ratio * 100),
      resetsAt: resetAt(balance?.expireTime ?? balance?.expire_time),
    }],
  };
}
