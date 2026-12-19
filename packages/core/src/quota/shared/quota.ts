import type { SubscriptionChannelId } from './subscription-channels.js';
import type { QuotaReadDiagnostic } from './quota-diagnostic.js';
import { QUOTA_SHORTCUT_ACCELERATOR } from './quota-shortcut.js';

export type QuotaPaceModel = 'uniform' | 'workdays' | 'automatic';
export interface QuotaProfile {
  id: string;
  provider: 'codex' | 'claude';
  label: string;
  directory: string;
  enabled: boolean;
  alerts?: boolean;
}
export interface QuotaProvenance {
  source: 'native' | 'omp';
  observer: string;
  observedAt: number | null;
  identityVerified: boolean;
  accountRef?: string;
}
export interface QuotaWindow {
  id: string;
  label: string;
  groupLabel?: string;
  usedPercent: number;
  resetsAt: number | null;
  timeKind?: 'reset' | 'expiry';
  durationSeconds?: number | null;
  /** Semantic cycle length for display and ordering; independent of label language. */
  periodSeconds?: number | null;
  used?: number;
  limit?: number;
  unit?: 'tokens' | 'requests' | 'credits' | 'USD';
  valueText?: string;
  /** Structured monetary balance; the legacy ring percentage is not a quota ratio. */
  balance?: { currency: 'CNY' | 'USD'; remaining: number | null };
  analysisEligible?: boolean;
  cycles?: import('./quota-insights.js').CycleSummary;
}
/** Resolve cycle length from explicit metadata, numeric duration, or a stable period ID. */
export function quotaWindowPeriodSeconds(window: QuotaWindow): number | null {
  if (typeof window.periodSeconds === 'number' && Number.isFinite(window.periodSeconds) && window.periodSeconds > 0) return window.periodSeconds;
  if (typeof window.durationSeconds === 'number' && Number.isFinite(window.durationSeconds) && window.durationSeconds > 0) return window.durationSeconds;
  const periods: Record<string, number> = {
    monthly: 31 * 86400, limit_month_total: 31 * 86400,
    weekly: 7 * 86400, 'seven-day': 7 * 86400, limit_7d: 7 * 86400,
    daily: 86400, 'five-hour': 18000, five_hour: 18000, limit_5h: 18000,
    session: 18000,
  };
  if (Object.hasOwn(periods, window.id)) return periods[window.id];
  const coded = /^(\d+(?:\.\d+)?)([hd])$/i.exec(window.id);
  if (coded) return Number(coded[1]) * (coded[2].toLowerCase() === 'h' ? 3600 : 86400);
  const numericSuffix = /^(?:account|feature:.+):(\d+)$/.exec(window.id);
  return numericSuffix ? Number(numericSuffix[1]) || null : null;
}
export interface QuotaSample {
  at: number; usedPercent: number; resetsAt: number | null;
  /** Only upstream duration evidence, never the UI's estimated period. */
  durationSeconds?: number;
  /** Non-reversible account join proof, available only for verified identities. */
  accountRef?: string; service?: string;
}
export interface QuotaAnalysis {
  paceDifference: number | null;
  paceBasis: QuotaPaceModel;
  /** Percentage points available in the next 24 hours at the selected weighted pace. */
  nextDayBudget?: number;
  etaAt: number | null;
  trend: QuotaSample[];
}
export interface QuotaServiceStatus {
  level: 'operational' | 'minor' | 'major' | 'critical' | 'maintenance' | 'unknown';
  checkedAt: number | null;
  stale: boolean;
  url: string;
  components?: { id: string; name: string; groupName?: string; level: QuotaServiceStatus['level'] }[];
  incidents?: { id: string; name: string; phase: string; level: QuotaServiceStatus['level']; componentIds: string[]; body: string; updatedAt: number | null; url: string }[];
  selectionEmpty?: boolean;
}
export interface QuotaServiceNotification {
  provider: string; label: string; level: QuotaServiceStatus['level']; url: string;
  components?: QuotaServiceStatus['components'];
  incidents?: QuotaServiceStatus['incidents'];
}
export interface QuotaProviderState {
  id: string;
  hasAccount?: boolean;
  access?: { method: 'api-key' | 'official-cli' | 'local-session' | 'official-page'; connected: boolean; url?: string; destination?: 'usage' | 'guide' };
  /** Instance-local counter for invalidating reader-scoped notices; never an account fingerprint. */
  notificationEpoch?: number;
  providerId?: string;
  profileLabel?: string;
  provenance?: QuotaProvenance;
  diagnostic?: QuotaReadDiagnostic;
  label: string;
  status: string;
  planLabel: string | null;
  fetchedAt: number | null;
  /** Latest completed reader query, including cached readings and failures. */
  queriedAt: number | null;
  stale: boolean;
  message: string | null;
  windows: QuotaWindow[];
  details: { id: string; label: string; text: string; valueKind?: 'unlimited' | 'exhausted'; resetsAt: number | null }[];
  resetCredits: number | null;
  /** Account-scoped, available Codex reset credits, as Unix seconds. Null means detail unavailable. */
  resetCreditExpirations?: number[] | null;
  refreshing: boolean;
  nextRefreshAt: number | null;
  analyses: Record<string, QuotaAnalysis>;
  service: QuotaServiceStatus | null;
}
export interface QuotaPreferences {
  /** Provider + verified anonymous account reference; shared by duplicate directories. */
  accountAlerts?: Record<string, { level: 'standard' | 'critical' | 'custom' | 'off'; thresholds?: number[] }>;
  providerOrder?: string[];
  /** Specific card ID -> preferred window ID; empty means automatic risk selection. */
  preferredWindows?: Record<string, string>;
  compact?: boolean;
  profiles?: QuotaProfile[];
  thresholdAlerts: boolean;
  resetAlerts: boolean;
  showSparkline: boolean;
  paceModel: QuotaPaceModel;
  channels: Partial<Record<SubscriptionChannelId, boolean>>;
  serviceAlerts?: boolean;
  /** Missing means all services, [] explicitly selects none. */
  serviceComponents?: Partial<Record<SubscriptionChannelId, string[]>>;
  resetTimeMode?: 'countdown' | 'date';
  quotaShortcut?: boolean;
  quotaShortcutAccelerator?: string;
}
export const DEFAULT_QUOTA_PREFERENCES: QuotaPreferences = {
  thresholdAlerts: true, resetAlerts: true, showSparkline: true, paceModel: 'uniform', channels: {},
  serviceAlerts: true, serviceComponents: {}, resetTimeMode: 'countdown', quotaShortcut: false,
  quotaShortcutAccelerator: QUOTA_SHORTCUT_ACCELERATOR,
};
export interface QuotaState {
  providers: QuotaProviderState[];
  preferences: QuotaPreferences;
  notice: string | null;
}
export type QuotaPreferencePatch = Partial<QuotaPreferences>;
export interface QuotaNavigationTarget {
  providerId: string;
  providerType: string;
  windowId?: string;
  /** Verified public account reference; never a credential fingerprint. */
  accountRef?: string;
}
export const QUOTA_GET = 'quota:get';
export const QUOTA_REFRESH = 'quota:refresh';
export const QUOTA_SET = 'quota:set';
export const QUOTA_CHANGED = 'quota:changed';
