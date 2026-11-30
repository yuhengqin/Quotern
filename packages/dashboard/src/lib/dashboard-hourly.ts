import type { HourlyUsageRow } from 'quotern-core';
import { calendarDatePrefix, type DashboardDateRange } from 'quotern-core/dashboard-range';
import { localDateAndHour } from 'quotern-core/timezone';
import { mergeKnownRequestCount, mergeRequestCount } from './local-metric-details.ts';

export const DASHBOARD_WEEKDAYS = [
  '周一',
  '周二',
  '周三',
  '周四',
  '周五',
  '周六',
  '周日',
] as const;

export const DASHBOARD_HOURS = Array.from({ length: 24 }, (_, hour) =>
  String(hour).padStart(2, '0'),
);

export interface DashboardHourlyUsageRow {
  day: (typeof DASHBOARD_WEEKDAYS)[number];
  hour: number;
  hourLabel: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  unpricedTokens?: number;
  durationMinutes: number;
  /** From API `localMetrics.requestCount`; null when incomplete. */
  requestCount?: number | null;
  /** Sum of known request evidence even when the total is incomplete. */
  knownRequestCount?: number;
}

/** Preserve the date on the axis when a rolling window crosses midnight. */
export function buildRollingHourlyRows(apiRows: HourlyUsageRow[], range: DashboardDateRange): DashboardHourlyUsageRow[] {
  const from = Date.parse(range.fromTime!);
  const to = Date.parse(range.toTime!);
  const result: DashboardHourlyUsageRow[] = [];
  let currentDay: { date: string; rows: DashboardHourlyUsageRow[] } | undefined;
  for (let stamp = Math.floor(from / 3_600_000) * 3_600_000; stamp < to; stamp += 3_600_000) {
    const { date, hour } = localDateAndHour(new Date(stamp));
    if (currentDay?.date !== date) {
      currentDay = { date, rows: buildFilledHourlyForDate(apiRows, date) };
    }
    const row = currentDay.rows[hour];
    result.push({ ...row, hourLabel: `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))} ${String(hour).padStart(2, '0')}:00` });
  }
  return result;
}

/**
 * Fill `0..upToHour` (or 0..23) from sparse API hourly rows for one local date.
 * Hours without usage are zero — no synthetic allocation.
 * Multiple source rows for the same hour are summed.
 */
export function buildFilledHourlyForDate(
  apiRows: HourlyUsageRow[],
  date: string,
  upToHour?: number,
): DashboardHourlyUsageRow[] {
  const maxHour =
    upToHour === undefined ? 23 : Math.min(Math.max(upToHour, 0), 23);
  const targetDate = calendarDatePrefix(date);
  type HourAgg = {
    tokens: number;
    costUsd: number;
    unpricedTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    requestCount?: number | null;
    knownRequestCount?: number;
  };
  const byHour = new Map<number, HourAgg>();
  for (const row of apiRows) {
    if (!targetDate || calendarDatePrefix(row.date) !== targetDate) continue;
    const hour = Number(row.hour);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) continue;
    const existing = byHour.get(hour) ?? {
      tokens: 0,
      costUsd: 0,
      unpricedTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
    };
    existing.tokens += row.tokens;
    existing.costUsd += row.costUsd;
    existing.unpricedTokens += row.unpricedTokens ?? 0;
    existing.inputTokens += row.inputTokens;
    existing.outputTokens += row.outputTokens;
    existing.cachedInputTokens += row.cachedInputTokens;
    if (row.localMetrics) {
      existing.requestCount = mergeRequestCount(
        existing.requestCount,
        row.localMetrics.requestCount,
      );
      existing.knownRequestCount = mergeKnownRequestCount(
        existing.knownRequestCount,
        row.localMetrics.knownRequestCount,
      );
    }
    byHour.set(hour, existing);
  }
  const day = weekdayForDate(targetDate || date);

  return Array.from({ length: maxHour + 1 }, (_, hour) => {
    const api = byHour.get(hour);
    const hourLabel = DASHBOARD_HOURS[hour] ?? String(hour).padStart(2, '0');
    if (!api) return emptyHourlyRow(day, hour, hourLabel);

    const inputTokens = api.inputTokens;
    const outputTokens = api.outputTokens;
    // Cache is a separate column (uncached input ≠ superset of cache reads).
    // Do not clamp cache to input, and do not fold cache into inputTokens —
    // trend charts and metric cards both expect uncached input here.
    const cachedInputTokens = Math.max(0, api.cachedInputTokens);
    return {
      day,
      hour,
      hourLabel,
      inputTokens,
      cachedInputTokens,
      outputTokens,
      totalTokens: api.tokens > 0 ? api.tokens : inputTokens + outputTokens + cachedInputTokens,
      costUsd: api.costUsd,
      ...(api.unpricedTokens > 0 ? { unpricedTokens: api.unpricedTokens } : {}),
      durationMinutes: 0,
      ...(api.requestCount !== undefined ? { requestCount: api.requestCount } : {}),
      ...(api.knownRequestCount !== undefined
        ? { knownRequestCount: api.knownRequestCount }
        : {}),
    };
  });
}

function emptyHourlyRow(
  day: (typeof DASHBOARD_WEEKDAYS)[number],
  hour: number,
  hourLabel: string,
): DashboardHourlyUsageRow {
  return {
    day,
    hour,
    hourLabel,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    durationMinutes: 0,
  };
}

export function weekdayForDate(value: string) {
  const date = parseUtcDate(value);
  const mondayIndex = (date.getUTCDay() + 6) % 7;
  return DASHBOARD_WEEKDAYS[mondayIndex];
}

export function parseUtcDate(value: string) {
  return new Date(`${value.slice(0, 10)}T00:00:00.000Z`);
}
