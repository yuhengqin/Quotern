import { useDashboardView } from '@quotern/dashboard-shared/use-dashboard-data';
import type { DashboardDateRange } from 'quotern-core/dashboard-range';
import type { DashboardData } from '../../../../../packages/dashboard/src/lib/dashboard-model.ts';
import { ensureLocalRange, fetchSyncStatus, fetchUsageDataset } from '@/lib/api';
import { buildDashboardDataFromDataset } from '@/lib/dashboard-data';
import { emptyDashboardData } from '@/lib/dashboard-mock-data';
import { stabilizeDashboardData } from '../../../../../packages/dashboard/src/lib/stabilize-dashboard-data';
import { subscribeAutomaticRefresh } from '../../../../../packages/dashboard/src/lib/dashboard-refresh';

export type DashboardDataSource = 'api';

const host = {
  now: () => new Date(), probe: fetchSyncStatus, ensureLocalRange, fetchUsageDataset, emptyDashboardData,
  buildDashboardDataFromDataset, stabilizeDashboardData, subscribeAutomaticRefresh,
};

export function useDashboardData(
  rangeDays: number,
  selectedDate?: string | null,
  dateRange?: DashboardDateRange | null,
  options: { enabled?: boolean } = {},
) {
  const view = useDashboardView<DashboardData>(host, rangeDays, selectedDate, dateRange, options);
  return { ...view, source: 'api' as const };
}
