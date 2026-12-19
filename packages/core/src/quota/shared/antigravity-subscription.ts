export type AntigravitySubscriptionStatus =
  | 'ready'
  | 'custom-provider'
  | 'not-installed'
  | 'not-signed-in'
  | 'access-denied'
  | 'expired'
  | 'temporarily-unavailable';

export interface AntigravityRateLimitWindow {
  id: string;
  label: string;
  groupLabel?: string;
  durationSeconds?: number;
  usedPercent: number;
  resetsAt: number | null;
}

export interface AntigravitySubscriptionSnapshot {
  status: AntigravitySubscriptionStatus;
  planLabel: string | null;
  limits: AntigravityRateLimitWindow[];
  fetchedAt: number | null;
  stale: boolean;
  message: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function percent(value: unknown, maximum: 1 | 100): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > maximum) return null;
  return maximum === 1 ? value * 100 : value;
}

function resetAt(value: unknown): number | null {
  if (typeof value !== 'string' || !value) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && timestamp > 0 ? Math.floor(timestamp / 1_000) : null;
}

/** 平铺的额度摘要和 OMP 记录通过官方 bucket ID 标识模型组及周期。 */
export function antigravityBucket(id: string) {
  const match = /^(gemini|3p)-(weekly|5h)$/.exec(id);
  if (!match) return null;
  return { groupLabel: match[1] === 'gemini' ? 'Gemini Models' : 'Claude and GPT models', window: match[2] };
}

/** 本地 RetrieveUserQuotaSummary 将 Cloud Code 的分组摘要放在 response 内。 */
export function mapAntigravityQuotaSummary(value: unknown): AntigravityRateLimitWindow[] {
  const root = asRecord(value);
  const summary = asRecord(root?.response) ?? root;
  const groups = Array.isArray(summary?.groups) && summary.groups.length ? summary.groups : [summary];
  const limits = new Map<string, AntigravityRateLimitWindow>();
  for (const entry of groups) {
    const group = asRecord(entry);
    if (!Array.isArray(group?.buckets)) continue;
    const name = typeof group.displayName === 'string' ? group.displayName.trim() : '';
    for (const item of group.buckets) {
      const bucket = asRecord(item);
      const id = bucket?.bucketId;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9][\w.:-]{0,159}$/.test(id) || limits.has(id)) continue;
      const known = antigravityBucket(id);
      const groupLabel = name || known?.groupLabel;
      const window = bucket?.window ?? known?.window;
      const remaining = percent(bucket?.remainingFraction, 1);
      if (!groupLabel || remaining === null || (window !== 'weekly' && window !== '5h') || (known && window !== known.window)) continue;
      limits.set(id, {
        id, groupLabel, label: window === 'weekly' ? '7d' : '5h',
        durationSeconds: window === 'weekly' ? 604800 : 18000,
        usedPercent: 100 - remaining,
        // 满额窗口可能在每次查询时返回向后滚动一个完整周期的时间。
        resetsAt: remaining === 100 ? null : resetAt(bucket?.resetTime),
      });
    }
  }
  return [...limits.values()];
}

/** @deprecated 仅为原有模型可用性接口保留，订阅额度请用 mapAntigravityQuotaSummary。 */
export function mapAntigravityModels(value: unknown): AntigravityRateLimitWindow[] {
  const root = asRecord(value);
  const models = asRecord(root?.models) ?? asRecord(asRecord(root?.data)?.models);
  if (!models) return [];

  const limits: AntigravityRateLimitWindow[] = [];
  for (const [id, item] of Object.entries(models)) {
    const model = asRecord(item);
    const quota = asRecord(model?.quotaInfo) ?? asRecord(model?.quota);
    const remaining = quota?.remainingFraction != null ? percent(quota.remainingFraction, 1) : percent(quota?.remainingPercentage, 100);
    if (!quota || remaining === null) continue;
    const label = String(model?.displayName ?? model?.label ?? model?.model ?? id).trim();
    if (!label) continue;
    limits.push({
      id,
      label,
      usedPercent: 100 - remaining,
      resetsAt: resetAt(quota.resetTime),
    });
  }

  return limits.sort((left, right) => left.usedPercent - right.usedPercent);
}

export function antigravityRemainingPercent(usedPercent: number): number {
  return Number.isFinite(usedPercent) ? Math.min(100, Math.max(0, 100 - usedPercent)) : 0;
}
