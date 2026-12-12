import type { UsageDataset } from '@quotern/dashboard-shared/usage-dataset';
import type { DashboardDateRange } from 'quotern-core/dashboard-range';
import type { DashboardData } from '../../../../../packages/dashboard/src/lib/dashboard-model.ts';
import { projectUsageDay, projectUsageRange, type ProjectionHost } from '../../../../../packages/dashboard/src/lib/dashboard-projection.ts';
import { buildMetricChanges, buildToolModelUsage, emptyDashboardData } from './dashboard-mock-data.js';

export { clipHourlyRowsToNow, withClippedTodayHourly } from '../../../../../packages/dashboard/src/lib/dashboard-projection.ts';

const desktop: ProjectionHost = {
  buildMetricChanges,
  buildToolModelUsage,
  minutesPerToken: 0,
  legacyRatios: () => ({ inputRatio: 0.78, cacheRatio: 0.2 }),
};

export function buildDashboardDataFromDataset(
  dataset: UsageDataset,
  rangeDays: number,
  dateRange?: DashboardDateRange | null,
): DashboardData {
  if (!dataset.dailyRows.length) return emptyDashboardData;
  return projectUsageRange(dataset, rangeDays, dateRange, new Date(), desktop);
}

export function projectDashboardForDate(data: DashboardData, date: string): DashboardData {
  return projectUsageDay(data, date, new Date(), desktop);
}
