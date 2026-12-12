import { useDashboardView } from '@quotern/dashboard-shared/use-dashboard-data';
import type { DashboardDateRange } from 'quotern-core/dashboard-range';
import type { DashboardDataWithTrends } from '../lib/dashboard-model.ts';
import { dashboardNow, isDemoMode } from '../lib/demo-runtime.ts';
import { ensureLocalRange, fetchUsageDataset } from '@/lib/api';
import { buildDashboardDataFromDataset, withClippedTodayHourly } from '@/lib/dashboard-data';
import { dashboardMockData, emptyDashboardData } from '@/lib/dashboard-mock-data';
import { isMockDataEnabled } from '@/lib/env';
import { stabilizeDashboardData } from '../lib/stabilize-dashboard-data.ts';
import { subscribeAutomaticRefresh } from '../lib/dashboard-refresh';

export type { DashboardDataSource } from '@quotern/dashboard-shared/use-dashboard-data';

const host = {
  now: dashboardNow, readOnly: isDemoMode, ensureLocalRange, fetchUsageDataset, emptyDashboardData,
  sample: () => isMockDataEnabled() ? withClippedTodayHourly(dashboardMockData) : undefined,
  buildDashboardDataFromDataset, stabilizeDashboardData, subscribeAutomaticRefresh,
};

export function useDashboardData(
  rangeDays: number,
  selectedDate?: string | null,
  dateRange?: DashboardDateRange | null,
  options: { enabled?: boolean } = {},
) {
  return useDashboardView<DashboardDataWithTrends>(host, rangeDays, selectedDate, dateRange, options);
}
