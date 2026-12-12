import type { SupportedLocale } from 'quotern-i18n';
import { formatTokenCount, formatUsageCost, type TokenUnitMode } from 'quotern-i18n/usage-numbers';

export const TRAY_USAGE_GET_CHANNEL = 'tray-usage:get';
export const TRAY_USAGE_SET_CHANNEL = 'tray-usage:set';
export const TRAY_USAGE_CHANGED_CHANNEL = 'tray-usage:changed';
export const TRAY_USAGE_MODE_GET_CHANNEL = 'tray-usage-mode:get';
export const TRAY_USAGE_MODE_SET_CHANNEL = 'tray-usage-mode:set';
export const TRAY_USAGE_MODE_CHANGED_CHANNEL = 'tray-usage-mode:changed';

/** macOS 菜单栏今日用量的展示内容。 */
export type TrayUsageMode = 'both' | 'tokens' | 'cost' | 'quota';
export const DEFAULT_TRAY_USAGE_MODE = 'both' satisfies TrayUsageMode;

export function isTrayUsageMode(value: unknown): value is TrayUsageMode {
  return value === 'both' || value === 'tokens' || value === 'cost' || value === 'quota';
}

export function formatTrayUsage(summary: {
  todayCostUsd?: number | null;
  todayTokens?: number | null;
  todayUnpricedTokens?: number;
}, mode: Exclude<TrayUsageMode, 'quota'> = DEFAULT_TRAY_USAGE_MODE, unit: TokenUnitMode = 'localized', locale: SupportedLocale = 'en'): string {
  const tokens = summary.todayTokens;
  const tokenText = typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0
    ? `${formatTokenCount(tokens, unit, locale)} Token` : '—';
  const costText = formatUsageCost({ costUsd: summary.todayCostUsd, tokens, unpricedTokens: summary.todayUnpricedTokens }, locale);
  if (mode === 'tokens') return tokenText;
  if (mode === 'cost') return costText;
  return `${tokenText} · ${costText}`;
}
