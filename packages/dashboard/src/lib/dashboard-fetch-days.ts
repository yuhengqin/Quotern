import { dashboardNow } from './demo-runtime.ts';
import { hourlyDaysForSelectedDate as coreHourlyDaysForSelectedDate, resolveDashboardFetchDays as coreResolveDashboardFetchDays, type DashboardDateRange } from 'quotern-core/dashboard-range';

export const hourlyDaysForSelectedDate = (selectedDate: string | null | undefined, now = dashboardNow()) => coreHourlyDaysForSelectedDate(selectedDate, now);
export const resolveDashboardFetchDays = (rangeDays: number, selectedDate?: string | null, now = dashboardNow(), dateRange?: DashboardDateRange | null) => coreResolveDashboardFetchDays(rangeDays, selectedDate, now, dateRange);
