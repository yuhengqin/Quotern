export { formatCompactTokenCount as formatTokens } from './utils.ts';

export function formatTokensExact(n: number): string {
  if (!Number.isFinite(n)) return '0';
  return Math.round(n).toLocaleString();
}

export { formatCost, formatUsd } from 'quotern-i18n/usage-numbers';

export function formatPct(n: number): string {
  if (!Number.isFinite(n)) return '—';
  if (n > 0 && n < 0.1) return '<0.1%';
  return `${n.toFixed(1)}%`;
}
