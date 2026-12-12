import { readUsageDataset, type UsageDataset, type UsageDatasetFetchDays, type ModelBreakdownResponse, type SyncStatus } from '@quotern/dashboard-shared/usage-dataset';
export type { UsageDataset, UsageDatasetFetchDays, ProjectBreakdownRow, ProjectModelBreakdownRow, ModelBreakdownResponse, SyncStatus } from '@quotern/dashboard-shared/usage-dataset';
import { appendDashboardRangeQuery, type DashboardDateRange } from 'quotern-core/dashboard-range';
import { LEADERBOARD_DEFAULT_LIMIT } from 'quotern-core/leaderboard';
import type { PricingCatalogResponse } from './pricing-data.ts';
import { readDemoBootstrap } from './demo-bootstrap.ts';
import type { PricingData, PricingStatus } from 'quotern-core';
export type { PricingCatalogRow, PricingCatalogResponse } from './pricing-data.ts';

/** The runtime owns prices; a standalone/offline panel can still use its bundle. */
export async function fetchPricingCatalog(url?: string): Promise<PricingCatalogResponse> {
  const { fetchPricingCatalog: fetchPublishedPricingCatalog, pricingDataToCatalog } = await import('./pricing-data.ts');
  if (url !== undefined) return fetchPublishedPricingCatalog(url);
  try {
    const data = await request<{ pricing: PricingData; status: Omit<PricingStatus, 'url'> }>('/functions/tud-pricing', {
      headers: authHeaders(), signal: AbortSignal.timeout(3_000), cache: 'no-store',
    });
    return { ...pricingDataToCatalog(data.pricing, data.status.hasOverlay ? 'runtime' : 'bundled', data.status.updatedAt), refreshing: data.status.refreshing };
  } catch { return fetchPublishedPricingCatalog(); }
}
import type {
  DailyUsageResponse,
  HourlyUsageResponse,
  LeaderboardMetric,
  LeaderboardOverviewResponse,
  LeaderboardRange,
  LeaderboardResponse,
  UsageReport,
  UsageSummary,
} from 'quotern-core';
import type { SessionMetrics } from 'quotern-core';
import { appendDeviceIdsQuery } from './device-filter.ts';
import type { AchievementSnapshot, AchievementOperation, AchievementPending, AchievementUpdateResult } from 'quotern-core/achievements';

export async function fetchSessionMetrics(days: number, range?: DashboardDateRange, sources: readonly string[] = []): Promise<SessionMetrics> {
  const { others } = apiPrefixes();
  const query = new URLSearchParams({ days: String(days) });
  appendDashboardRangeQuery(query, range);
  if (sources.length) query.set('sources', sources.join(','));
  return request<SessionMetrics>(`${others}usage-sessions?${query}`, { headers: authHeaders() });
}

export async function fetchUsageReport(days: number, range?: DashboardDateRange, sources: readonly string[] = []): Promise<UsageReport> {
  const { others } = apiPrefixes();
  const query = new URLSearchParams({ period: 'overview' });
  if (range) {
    appendDashboardRangeQuery(query, range);
  } else {
    query.set('days', String(days));
  }
  if (sources.length) query.set('sources', sources.join(','));
  return request<UsageReport>(`${others}usage-report?${query.toString()}`, { headers: authHeaders() });
}

export async function fetchAchievements(): Promise<AchievementSnapshot | AchievementPending> {
  return request<AchievementSnapshot | AchievementPending>(`${apiPrefixes().others}achievements`, { headers: authHeaders() });
}

export async function updateAchievements(operation: AchievementOperation): Promise<AchievementUpdateResult> {
  if (isDemoMode() && ['claim-notice', 'seen'].includes(operation.operation)) {
    const snapshot = await fetchAchievements();
    return 'pending' in snapshot ? snapshot : { snapshot };
  }
  return request<AchievementUpdateResult>(`${apiPrefixes().others}achievements`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(operation),
  });
}

export type {
  DailyProjectUsage,
  DailyUsageResponse,
  DailyUsageRow,
  HourlyUsageResponse,
  HourlyUsageRow,
  LeaderboardBoard,
  LeaderboardMetric,
  LeaderboardOverviewResponse,
  LeaderboardRange,
  LeaderboardResponse,
  LeaderboardRow,
  LeaderboardUserProfile,
  ModelBreakdownRow,
  ModelUsageRow,
  SourceUsageRow,
  ToolLeaderboard,
  UsageSummary,
} from 'quotern-core';

export interface LeaderboardFilterOptions {
  tools: Array<{ key: string; displayName: string }>;
  models: Array<{ tool: string; model: string }>;
}

export interface LeaderboardFilters {
  tool?: string;
  model?: string;
}

/**
 * Unified response envelope used by both the cloud API and the
 * CLI local-api (8252):
 *
 *   { success: true,  message: 'ok',        data: T }
 *   { success: false, message: 'CODE_NAME', data: null }
 *
 * `request<T>` enforces this contract at the fetch boundary:
 *   - non-2xx HTTP      → throw `Error('NAME ${status}')`
 *   - 2xx but `success=false` → throw `Error(message)` (server-side code)
 *   - 2xx and `success=true`  → return `data` (the inner payload, not the envelope)
 *
 * Callers always work with the unwrapped `data` shape (e.g. `UsageSummary`
 * directly), so they never have to walk `.data.xxx` and never see `null`
 * where an object was expected.
 */
interface Envelope<T> {
  success: boolean;
  message: string;
  data: T | null;
}

export async function request<T>(input: string, init?: RequestInit): Promise<T> {
  if (isDemoMode() && !['GET', 'HEAD'].includes((init?.method ?? 'GET').toUpperCase())) throw new Error('DEMO_READ_ONLY');
  if ((init?.method ?? 'GET').toUpperCase() === 'GET') {
    const data = readDemoBootstrap<T>(input);
    if (data !== undefined) return data;
  }
  const res = await fetch(input, init);
  if (res.status === 404 && input.startsWith('/functions/tud-usage-dataset?')) throw Object.assign(new Error('HTTP 404'), { status: 404 });
  let body: Envelope<T> | null = null;
  try {
    body = (await res.json()) as Envelope<T>;
  } catch {
    // Non-JSON body (e.g. plain "404 Not Found" from a missed proxy).
    throw new Error(`${init?.method ?? 'GET'} ${input} → ${res.status}`);
  }
  if (!res.ok || !body || body.success !== true || body.data === null) {
    const code = body?.message ?? `HTTP ${res.status}`;
    throw new Error(code);
  }
  return body.data;
}

export interface TudConfigView {
  deviceId: string;
  statsSince: string;
  localCollectSince?: string;
  lastSyncAt: string | null;
}

/** Both browser and Electron panels read the local runtime. */
export function isCliBackend(): boolean {
  return true;
}

function functionsPrefix(): string {
  return '/functions/tud-';
}

function apiPrefixes(): { summary: string; others: string } {
  const prefix = functionsPrefix();
  return {
    summary: `${prefix}account-usage-summary`,
    others: prefix,
  };
}

function authHeaders(): Record<string, string> {
  return {};
}

export async function fetchSummary(): Promise<UsageSummary> {
  const { summary } = apiPrefixes();
  return request<UsageSummary>(appendDeviceIdsQuery(summary), {
    headers: authHeaders(),
  });
}

function dateRangeQuery(range?: DashboardDateRange): string {
  const query = new URLSearchParams();
  appendDashboardRangeQuery(query, range);
  return query.size ? `&${query}` : '';
}

export async function fetchDaily(days = 90, range?: DashboardDateRange): Promise<DailyUsageResponse> {
  const { others } = apiPrefixes();
  return request<DailyUsageResponse>(
    appendDeviceIdsQuery(`${others}usage-daily?days=${days}${dateRangeQuery(range)}`),
    {
      headers: authHeaders(),
    },
  );
}

export async function fetchHourly(days = 1, range?: DashboardDateRange): Promise<HourlyUsageResponse> {
  const { others } = apiPrefixes();
  return request<HourlyUsageResponse>(
    appendDeviceIdsQuery(`${others}usage-hourly?days=${days}${dateRangeQuery(range)}`),
    {
      headers: authHeaders(),
    },
  );
}

export async function fetchModelBreakdown(days = 30, range?: DashboardDateRange): Promise<ModelBreakdownResponse> {
  const { others } = apiPrefixes();
  return request<ModelBreakdownResponse>(
    appendDeviceIdsQuery(`${others}usage-model-breakdown?days=${days}${dateRangeQuery(range)}`),
    { headers: authHeaders() },
  );
}

export async function fetchLeaderboard(
  days: number,
  metric: LeaderboardMetric,
  limit = LEADERBOARD_DEFAULT_LIMIT,
): Promise<LeaderboardResponse> {
  const { others } = apiPrefixes();
  const query = new URLSearchParams({
    days: String(days),
    limit: String(limit),
    metric,
  });
  return request<LeaderboardResponse>(
    `${others}leaderboard?${query.toString()}`,
    { headers: authHeaders() },
  );
}

export async function fetchLeaderboardOverview(
  range: LeaderboardRange,
  limit = LEADERBOARD_DEFAULT_LIMIT,
  filters: LeaderboardFilters = {},
): Promise<LeaderboardOverviewResponse> {
  const { others } = apiPrefixes();
  const query = new URLSearchParams({
    range,
    limit: String(limit),
  });
  if (filters.tool) query.set('tool', filters.tool);
  if (filters.model) query.set('model', filters.model);
  return request<LeaderboardOverviewResponse>(
    `${others}leaderboard-overview?${query.toString()}`,
    { headers: authHeaders() },
  );
}

export interface LeaderboardPreference {
  hideFromLeaderboard: boolean;
}

export async function fetchLeaderboardPreference(): Promise<LeaderboardPreference> {
  const { others } = apiPrefixes();
  return request<LeaderboardPreference>(`${others}leaderboard-preference`, {
    headers: authHeaders(),
  });
}

export async function updateLeaderboardPreference(
  hideFromLeaderboard: boolean,
): Promise<LeaderboardPreference> {
  const { others } = apiPrefixes();
  return request<LeaderboardPreference>(`${others}leaderboard-preference`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ hideFromLeaderboard }),
  });
}

export async function fetchSyncStatus(): Promise<SyncStatus> {
  const { others } = apiPrefixes();
  return request<SyncStatus>(`${others}sync-status`, { headers: authHeaders() });
}

export function fetchUsageDataset(days: UsageDatasetFetchDays): Promise<UsageDataset> {
  return readUsageDataset(days, {
    request, fetchSummary, fetchSyncStatus, fetchDaily, fetchHourly, fetchModelBreakdown,
  }, isDemoMode());
}

export interface TriggerSyncResult {
  status?: 'success' | 'skipped' | 'partial' | 'failed';
  ok: boolean;
  results: unknown[];
  message: string;
}

export async function triggerSync(): Promise<TriggerSyncResult> {
  const { others } = apiPrefixes();
  return request<TriggerSyncResult>(`${others}trigger-sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: '{}',
  });
}

export interface EnsureLocalRangeResult {
  expanded: boolean;
  localCollectSince: string;
  statsSince: string;
  sync: { ok: boolean; results: unknown[] } | null;
  message: string;
}

/** Expand local collect floor for today/7D/30D/90D and re-sync when needed. */
export async function ensureLocalRange(
  days: number,
  custom = false,
): Promise<EnsureLocalRangeResult> {
  if (isDemoMode()) {
    const config = await fetchConfig();
    return { expanded: false, localCollectSince: config.localCollectSince ?? config.statsSince, statsSince: config.statsSince, sync: null, message: `Demo snapshot ${getDemoMetadata()!.exportedAt}` };
  }
  const { others } = apiPrefixes();
  const result = await request<EnsureLocalRangeResult>(`${others}ensure-local-range`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ days, custom }),
  });
  if (result.sync && !result.sync.ok) throw new Error('LOCAL_RANGE_SYNC_INCOMPLETE');
  return result;
}

export async function fetchConfig(): Promise<TudConfigView> {
  const { others } = apiPrefixes();
  return request<TudConfigView>(`${others}config`, { headers: authHeaders() });
}

export function apiErrorHint(message: string): string | null {
  const lower = message.toLowerCase();
  if (
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    message.includes('→ 404') ||
    message.includes('→ 503')
  ) {
    return '请先运行 pnpm start，或确认 API 服务已启动。';
  }
  if (lower.includes('unauthorized') || message.includes('401')) {
    return isCliBackend()
      ? null
      : '请在「设置」中配置鉴权 Token，或检查 Token 是否有效。';
  }
  return null;
}
import { isDemoMode, getDemoMetadata } from './demo-runtime.ts';
