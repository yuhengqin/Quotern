import { localDateDaysAgo, localDateNow } from './stats-timezone';
import { i18n, normalizeLocale, translate, type SupportedLocale } from 'quotern-i18n';

export type TimeRangeKey = 'week' | 'month' | 'all';

export const TIME_RANGE_OPTIONS: {
  key: TimeRangeKey;
  label: string;
  days: number;
}[] = [
  { key: 'week', get label() { return translate(normalizeLocale(i18n.resolvedLanguage), 'desktop.timeRange.week'); }, days: 7 },
  { key: 'month', get label() { return translate(normalizeLocale(i18n.resolvedLanguage), 'desktop.timeRange.month'); }, days: 30 },
  { key: 'all', get label() { return translate(normalizeLocale(i18n.resolvedLanguage), 'desktop.timeRange.all'); }, days: 365 },
];

export function daysForRange(key: TimeRangeKey): number {
  return TIME_RANGE_OPTIONS.find((o) => o.key === key)?.days ?? 30;
}

/** Asia/Shanghai YYYY-MM-DD for today and (today - days + 1). */
export function rangeDateBounds(days: number, now = new Date()): {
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
 * For the all-time option, clamp start to statsSince when it falls inside the window.
 */
export function formatRangeLabel(
  key: TimeRangeKey,
  statsSince: string | null | undefined,
  now = new Date(),
  locale: SupportedLocale = normalizeLocale(i18n.resolvedLanguage),
): string {
  const days = daysForRange(key);
  const { start, end } = rangeDateBounds(days, now);
  let from = start;
  if (key === 'all' && statsSince) {
    const sinceDay = statsSince.slice(0, 10);
    if (sinceDay > from) from = sinceDay;
  }
  return `${formatCalendarDate(from, locale)} ~ ${formatCalendarDate(end, locale)}`;
}

function formatCalendarDate(isoDay: string, locale: SupportedLocale): string {
  const [year, month, day] = isoDay.split('-').map(Number);
  if (!year || !month || !day) return isoDay;
  // The API day is already defined in Asia/Shanghai. UTC here only prevents
  // presentation from shifting that calendar day in a different local zone.
  return new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'numeric', day: 'numeric', timeZone: 'UTC' })
    .format(new Date(Date.UTC(year, month - 1, day)));
}
