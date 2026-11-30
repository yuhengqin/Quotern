import { DEFAULT_QUOTA_PREFERENCES, type QuotaPreferences } from 'quotern-core/quota/shared/quota';
import { resolveQuotaShortcut } from 'quotern-core/quota/shared/quota-shortcut';

export const QUOTA_TEST_NOTIFICATION = 'quota:test-notification';
export const QUOTA_SHORTCUT_GET = 'quota:shortcut-get';
export { QUOTA_SHORTCUT_ACCELERATOR, normalizeQuotaShortcut, resolveQuotaShortcut } from 'quotern-core/quota/shared/quota-shortcut';

export function prepareQuotaShortcut(preferences: Partial<Pick<QuotaPreferences, 'quotaShortcut' | 'quotaShortcutAccelerator'>>,
  patch: unknown, platform: string): { enabled: boolean; accelerator: string | null } {
  if (patch === undefined) patch = {};
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw Error('QUOTA_SHORTCUT_INVALID');
  const input = patch as Record<string, unknown>;
  const hasEnabled = Object.prototype.hasOwnProperty.call(input, 'quotaShortcut');
  const hasKey = Object.prototype.hasOwnProperty.call(input, 'quotaShortcutAccelerator');
  if (hasEnabled && typeof input.quotaShortcut !== 'boolean') throw Error('QUOTA_SHORTCUT_INVALID');
  const enabled = hasEnabled ? input.quotaShortcut as boolean : preferences.quotaShortcut ?? DEFAULT_QUOTA_PREFERENCES.quotaShortcut!;
  if (!enabled && !hasKey) return { enabled, accelerator: null };
  const resolved = resolveQuotaShortcut(hasKey ? input.quotaShortcutAccelerator
    : preferences.quotaShortcutAccelerator ?? DEFAULT_QUOTA_PREFERENCES.quotaShortcutAccelerator, platform);
  if (!resolved) throw Error('QUOTA_SHORTCUT_INVALID');
  const parts = resolved.split('+');
  const key = parts.pop()!;
  const nativeKeys: Record<string, string> = {
    Return: 'Enter', MediaNextTrack: 'MediaTrackNext', MediaPreviousTrack: 'MediaTrackPrevious',
    numdec: 'NumpadDecimal', numsub: 'NumpadSubtract',
    nummult: 'NumpadMultiply', numdiv: 'NumpadDivide',
  };
  parts.push(nativeKeys[key] ?? key);
  return { enabled, accelerator: parts.join('+') };
}
