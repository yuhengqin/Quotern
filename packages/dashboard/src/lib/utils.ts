import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import { i18n, normalizeLocale, notifyDisplayPreferencesChanged } from 'quotern-i18n';
import { formatTokenCount, type TokenUnitMode } from 'quotern-i18n/usage-numbers';
import { demoStorageKey } from '#demo-runtime';

const TOKEN_UNIT_STORAGE_KEY = 'quotern-token-unit-mode';

export type { TokenUnitMode };

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === null || event.key === demoStorageKey(TOKEN_UNIT_STORAGE_KEY)) notifyDisplayPreferencesChanged();
  });
}

function displayLocale() {
  return normalizeLocale(i18n.resolvedLanguage ?? i18n.language);
}

export function usesEastAsianTokenUnits(): boolean {
  return displayLocale() !== 'en';
}

export function getTokenUnitMode(): TokenUnitMode {
  try {
    const saved = localStorage.getItem(demoStorageKey(TOKEN_UNIT_STORAGE_KEY));
    if (saved === 'international') return 'international';
    // Keep the former Chinese choice, but let it follow the current language.
    return 'localized';
  } catch {
    return 'localized';
  }
}

export function setTokenUnitMode(mode: TokenUnitMode): void {
  try {
    localStorage.setItem(demoStorageKey(TOKEN_UNIT_STORAGE_KEY), mode);
  } catch {
    // Private browsing can block storage; the display follows the current language.
  }
  notifyDisplayPreferencesChanged();
}

/**
 * Combine class names with Tailwind-aware conflict resolution.
 * Shared class-name helper for business components and chart primitives.
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Format a potentially large Token count using the UI's saved unit preference.
 *
 * The localized style follows the interface language; K/M/B/T stays selectable.
 */
export function formatCompactTokenCount(
  value: number,
  mode: TokenUnitMode = getTokenUnitMode(),
  requestedLocale?: string,
): string {
  if (!Number.isFinite(value)) return '0';

  const locale = requestedLocale ? normalizeLocale(requestedLocale) : displayLocale();
  return formatTokenCount(value, mode, locale);
}
