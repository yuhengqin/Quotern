import { localDateDaysAgo, localDateNow } from './stats-timezone.ts';
import { dashboardNow } from './demo-runtime.ts';

export type TimeRangeKey = 'week' | 'month' | 'all';

export const TIME_RANGE_OPTIONS: {
  key: TimeRangeKey;
  label: string;
  days: number;
}[] = [
  { key: 'week', label: '周', days: 7 },
  { key: 'month', label: '月', days: 30 },
  { key: 'all', label: '不限制', days: 365 },
];

export function daysForRange(key: TimeRangeKey): number {
  return TIME_RANGE_OPTIONS.find((o) => o.key === key)?.days ?? 30;
}

/** Asia/Shanghai YYYY-MM-DD for today and (today - days + 1). */
export function rangeDateBounds(days: number, now = dashboardNow()): {
  start: string;
  end: string;
} {
  return {
    start: localDateDaysAgo(days, undefined, now),
    end: localDateNow(undefined, now),
  };
}

/**
 * Display label for the active query window.
 * For「不限制」, clamp start to statsSince when it falls inside the window.
 */
export function formatRangeLabel(
  key: TimeRangeKey,
  statsSince: string | null | undefined,
  now = dashboardNow(),
): string {
  const days = daysForRange(key);
  const { start, end } = rangeDateBounds(days, now);
  let from = start;
  if (key === 'all' && statsSince) {
    const sinceDay = statsSince.slice(0, 10);
    if (sinceDay > from) from = sinceDay;
  }
  return `${from} ~ ${end}`;
}
