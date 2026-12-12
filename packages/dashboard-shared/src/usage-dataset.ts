import { previousRollingRange, type DashboardDateRange } from 'quotern-core/dashboard-range';
import type {
  DailyUsageResponse, DailyUsageRow, HourlyUsageResponse, HourlyUsageRow, ModelBreakdownRow, UsageSummary,
} from 'quotern-core';

export interface ProjectModelBreakdownRow {
  model: string;
  source: string;
  tokens: number;
  costUsd: number;
  pct: number;
}

export interface ProjectBreakdownRow {
  project: string;
  tokens: number;
  costUsd: number;
  pct: number;
  models?: ProjectModelBreakdownRow[];
}

export interface ModelBreakdownResponse {
  models: ModelBreakdownRow[];
  projects: ProjectBreakdownRow[];
}

export interface UsageDataset {
  window?: { dailyRows: DailyUsageRow[]; hourlyRows: HourlyUsageRow[]; previousHourlyRows: HourlyUsageRow[] };
  summary: UsageSummary;
  dailyRows: DailyUsageRow[];
  hourlyRows: HourlyUsageRow[];
  modelRows: ModelBreakdownRow[];
  projectRows: ProjectBreakdownRow[];
  syncStatus: SyncStatus | null;
}

export interface SyncStatus {
  lastSyncAt: string | null;
  /** Server ingest floor; present on cloud sync-status. */
  ingestMinOccurredAt?: string | null;
  statsSince: string;
  sources: Record<
    string,
    {
      status: string;
      hook: string;
      syncMode: string;
      message?: string;
    }
  >;
}

export type UsageDatasetFetchDays =
  | number
  | {
      dailyDays: number;
      breakdownDays: number;
      hourlyDays?: number;
      dailyRange?: DashboardDateRange;
      hourlyRange?: DashboardDateRange;
      breakdownRange?: DashboardDateRange;
    };

function normalizeUsageDatasetDays(days: UsageDatasetFetchDays): {
  dailyDays: number;
  breakdownDays: number;
  hourlyDays: number;
  dailyRange?: DashboardDateRange;
  hourlyRange?: DashboardDateRange;
  breakdownRange?: DashboardDateRange;
} {
  if (typeof days === 'number') {
    return { dailyDays: days, breakdownDays: days, hourlyDays: days };
  }
  return {
    ...days,
    dailyDays: days.dailyDays,
    breakdownDays: days.breakdownDays,
    hourlyDays: days.hourlyDays ?? days.breakdownDays,
  };
}

interface Transport {
  request<T>(input: string, init?: RequestInit): Promise<T>;
  fetchSummary(): Promise<UsageSummary>;
  fetchSyncStatus(): Promise<SyncStatus>;
  fetchDaily(days: number, range?: DashboardDateRange): Promise<DailyUsageResponse>;
  fetchHourly(days: number, range?: DashboardDateRange): Promise<HourlyUsageResponse>;
  fetchModelBreakdown(days: number, range?: DashboardDateRange): Promise<ModelBreakdownResponse>;
}

/** Use the atomic read when available. Only older runtimes and static demos need fan-out. */
export async function readUsageDataset(days: UsageDatasetFetchDays, io: Transport, bootstrap = false): Promise<UsageDataset> {
  const query = normalizeUsageDatasetDays(days);
  if (!bootstrap) {
    try {
      return await io.request<UsageDataset>('/functions/tud-usage-dataset?query=' + encodeURIComponent(JSON.stringify(query)));
    } catch (error) {
      if ((error as { status?: number })?.status !== 404) throw error;
    }
  }
  const { fetchSummary, fetchSyncStatus, fetchDaily, fetchHourly, fetchModelBreakdown } = io;
  const { dailyDays, breakdownDays, hourlyDays, dailyRange, hourlyRange, breakdownRange } = query;
  const [summary, syncStatus, daily, hourly, models, window] = await Promise.all([
    fetchSummary(),
    fetchSyncStatus().catch(() => null),
    fetchDaily(dailyDays, dailyRange),
    fetchHourly(hourlyDays, hourlyRange),
    fetchModelBreakdown(breakdownDays, breakdownRange),
    breakdownRange?.fromTime ? Promise.all([
      fetchDaily(2, breakdownRange), fetchHourly(2, breakdownRange), fetchHourly(3, previousRollingRange(breakdownRange)),
    ]).then(([current, hours, previous]) => ({ dailyRows: current.days, hourlyRows: hours.hours, previousHourlyRows: previous.hours })) : undefined,
  ]);

  return {
    ...(window ? { window } : {}),
    summary,
    syncStatus,
    dailyRows: daily.days ?? [],
    hourlyRows: hourly.hours ?? [],
    modelRows: (models.models ?? []).filter((row) => row.tokens > 0),
    projectRows: (models.projects ?? []).filter((row) => row.tokens > 0),
  };
}
