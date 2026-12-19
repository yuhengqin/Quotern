/** Read-only subset of the local DeepSeek account balance snapshot. */
export type DeepSeekSubscriptionStatus =
  | 'ready'
  | 'custom-provider'
  | 'not-installed'
  | 'not-signed-in'
  | 'authorization-required'
  | 'access-denied'
  | 'expired'
  | 'temporarily-unavailable';

export interface DeepSeekBalanceWindow {
  id: 'balance-cny' | 'balance-usd';
  currency: 'CNY' | 'USD';
  label: string;
  /** Legacy shape only. There is no denominator or percentage for an API balance. */
  usedPercent: number;
  /** Legacy text for clients without structured currency support. */
  description: string | null;
  /** Remaining balance in the indicated currency; null when unknown. */
  remaining: number | null;
  /** Reported total balance; null when unknown. */
  total: number | null;
  /** Unix timestamp in seconds (DeepSeek currently returns no expiry, so always null). */
  resetsAt: number | null;
}

export interface DeepSeekSubscriptionSnapshot {
  status: DeepSeekSubscriptionStatus;
  planLabel: string | null;
  limits: DeepSeekBalanceWindow[];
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

function amount(value: unknown): number | null {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value))) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

/** total_balance is the remaining money, not the original spending limit. */
export function mapDeepSeekBalance(value: unknown): Pick<DeepSeekSubscriptionSnapshot, 'planLabel' | 'limits'> {
  const root = asRecord(value);
  const empty = { planLabel: null, limits: [] };
  if (!root) return empty;
  const rows = root.balance_infos ?? root.balanceInfos ?? [root.balance ?? root];
  if (!Array.isArray(rows)) return empty;
  const limits: DeepSeekBalanceWindow[] = [];
  for (const raw of rows) {
    const row = asRecord(raw);
    const currency = row?.currency ?? (root.balance_infos || root.balanceInfos ? null : 'CNY');
    if (!row || (currency !== 'CNY' && currency !== 'USD') || limits.some(limit => limit.currency === currency)) return empty;
    const total = row.total_balance ?? row.totalBalance;
    const granted = amount(row.granted_balance ?? row.grantedBalance);
    const toppedUp = amount(row.topped_up_balance ?? row.toppedUpBalance);
    const remaining = total == null && !root.balance_infos && granted !== null && toppedUp !== null
      ? amount(granted + toppedUp) : amount(total);
    if (remaining === null) return empty;
    limits.push({
      id: currency === 'USD' ? 'balance-usd' : 'balance-cny', currency, label: currency + ' 余额',
      usedPercent: 0, remaining, total: remaining, resetsAt: null,
      description: '余额 ' + (currency === 'USD' ? '$' : '¥') + remaining.toFixed(2),
    });
  }
  return { planLabel: null, limits };
}

export function deepSeekRemainingPercent(usedPercent: number): number {
  if (!Number.isFinite(usedPercent)) return 0;
  return Math.min(100, Math.max(0, 100 - usedPercent));
}
