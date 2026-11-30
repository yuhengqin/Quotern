import { dashboardNow } from './demo-runtime.ts';
import {
  dashboardRangeCacheKey as coreDashboardRangeCacheKey,
  dateRangeLookback as coreDateRangeLookback,
  isDashboardDateRange as coreIsDashboardDateRange,
  rollingDayRange as coreRollingDayRange,
  type DashboardDateRange,
} from 'quotern-core/dashboard-range';

// The shared picker imports its host's range module.
export { CUSTOM_RANGE_LOOKBACK_DAYS, formatDashboardDateRange } from 'quotern-core/dashboard-range';
export type { DashboardDateRange } from 'quotern-core/dashboard-range';
export const rollingDayRange = (now = dashboardNow()) => coreRollingDayRange(now);
export const dateRangeLookback = (range: DashboardDateRange, now = dashboardNow()) => coreDateRangeLookback(range, now);
export const isDashboardDateRange = (value: unknown, now = dashboardNow()): value is DashboardDateRange => coreIsDashboardDateRange(value, now);
export const dashboardRangeCacheKey = (days: number, range?: DashboardDateRange | null, now = dashboardNow()) => coreDashboardRangeCacheKey(days, range, now);
