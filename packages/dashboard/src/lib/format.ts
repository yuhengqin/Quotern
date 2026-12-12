export { formatCompactTokenCount as formatTokens } from './utils.ts';

export function formatTokensExact(n: number): string {
  if (!Number.isFinite(n)) return '0';
  return Math.round(n).toLocaleString();
}

export { formatCost, formatUsageCost, formatUsd } from 'quotern-i18n/usage-numbers';

/** Translation strings for some rates already include the percent sign. */
export function formatPercentageValue(n: number, precision: 0 | 1 = 1): string {
  if (!Number.isFinite(n)) return '—';
  const step = precision === 0 ? 1 : 0.1;
  if (n > 0 && n < step) return `<${step}`;
  if (n < 100 && n > 100 - step) return `>${100 - step}`;
  return n.toFixed(precision);
}

export function formatPct(n: number, precision: 0 | 1 = 1): string {
  return Number.isFinite(n) ? `${formatPercentageValue(n, precision)}%` : '—';
}
