import type { SupportedLocale } from './locale.js';

const TOKEN_COUNT_UNITS = [
  { value: 1_000_000_000_000, suffix: 'T' },
  { value: 1_000_000_000, suffix: 'B' },
  { value: 1_000_000, suffix: 'M' },
  { value: 1_000, suffix: 'K' },
] as const;

const EAST_ASIAN_TOKEN_COUNT_UNITS = {
  'zh-CN': [
    { value: 1_000_000_000_000, suffix: '万亿' },
    { value: 100_000_000, suffix: '亿' },
    { value: 10_000, suffix: '万' },
  ],
  ja: [
    { value: 1_000_000_000_000, suffix: '兆' },
    { value: 100_000_000, suffix: '億' },
    { value: 10_000, suffix: '万' },
  ],
  ko: [
    { value: 1_000_000_000_000, suffix: '조' },
    { value: 100_000_000, suffix: '억' },
    { value: 10_000, suffix: '만' },
  ],
} as const;

export type TokenUnitMode = 'localized' | 'international';

export function formatTokenCount(value: number, mode: TokenUnitMode, locale: SupportedLocale): string {
  if (!Number.isFinite(value)) return '—';
  if (mode === 'localized' && locale !== 'en') return formatEastAsianTokenCount(value, locale);

  const absoluteValue = Math.abs(value);
  const unitIndex = TOKEN_COUNT_UNITS.findIndex(
    (unit) => absoluteValue >= unit.value,
  );

  if (unitIndex === -1) {
    return Math.round(value).toLocaleString(locale);
  }

  let selectedIndex = unitIndex;
  let unit = TOKEN_COUNT_UNITS[selectedIndex];
  let scaledValue = roundCompactValue(value / unit.value);

  if (
    Math.abs(scaledValue) >= 1_000 &&
    selectedIndex > 0
  ) {
    selectedIndex -= 1;
    unit = TOKEN_COUNT_UNITS[selectedIndex];
    scaledValue = roundCompactValue(value / unit.value);
  }

  return `${scaledValue.toLocaleString(locale, {
    maximumFractionDigits: 1,
  })}${unit.suffix}`;
}

function formatEastAsianTokenCount(value: number, locale: Exclude<SupportedLocale, 'en'>): string {
  const units = EAST_ASIAN_TOKEN_COUNT_UNITS[locale];
  const absoluteValue = Math.abs(value);
  const unitIndex = units.findIndex(
    (unit) => absoluteValue >= unit.value,
  );
  if (unitIndex === -1) return Math.round(value).toLocaleString(locale);

  let selectedIndex = unitIndex;
  let unit = units[selectedIndex];
  let scaledValue = Number((value / unit.value).toPrecision(4));
  if (Math.abs(scaledValue) >= 10_000 && selectedIndex > 0) {
    selectedIndex -= 1;
    unit = units[selectedIndex];
    scaledValue = Number((value / unit.value).toPrecision(4));
  }

  return `${scaledValue.toLocaleString(locale, {
    maximumSignificantDigits: 4,
  })}${unit.suffix}`;
}

function roundCompactValue(value: number) {
  return Math.round(value * 10) / 10;
}

export function formatUsd(
  n: number | null | undefined,
  locale?: string,
  { lowerBound = false }: { lowerBound?: boolean } = {},
): string {
  return formatCost(n, 'USD', locale, { lowerBound });
}

export function formatCost(
  n: number | null | undefined,
  currency: 'USD' | 'CNY',
  locale?: string,
  { lowerBound = false }: { lowerBound?: boolean } = {},
): string {
  if (n == null || !Number.isFinite(n)) return '—';
  const symbol = currency === 'CNY' ? '¥' : '$';
  if (n === 0) return `${symbol}0`;
  if (Math.abs(n) < 0.01) {
    if (lowerBound && n > 0) return `> ${symbol}0`;
    return n > 0 ? `<${symbol}0.01` : `>-${symbol}0.01`;
  }
  const amount = Math.abs(n).toLocaleString(locale, { maximumFractionDigits: 2 });
  return `${lowerBound ? '≥ ' : ''}${n < 0 ? '-' : ''}${symbol}${amount}`;
}
