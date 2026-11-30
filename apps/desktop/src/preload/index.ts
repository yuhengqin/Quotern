/**
 * Shared desktop bridge for quotern-desktop.
 *
 * Creates the audited renderer surface for a host transport:
 *  - window controls (minimize / maximize / close)
 *  - tud.api.request → in-process local-api (same contract as CLI :8252)
 *  - tud.onDataSynced → Core poll / sync watcher refresh
 */
import { parseOpenSettingsDetail, type OpenSettingsDetail } from '../shared/settings-navigation';
import { DSH_PET_GET, DSH_PET_ACTION, DSH_PET_CHANGED, DSH_PET_NAVIGATION, DSH_PET_NAVIGATION_GET, DSH_PET_NAVIGATION_ACK, type DshPetAction, type DshPetState, type SessionNavigation } from '../shared/dsh-pet';
import { QUOTA_CHANGED, QUOTA_GET, QUOTA_REFRESH, QUOTA_SET, type QuotaPreferencePatch, type QuotaState } from '../shared/quota';
import { QUOTA_TEST_NOTIFICATION, QUOTA_SHORTCUT_GET } from '../shared/quota-desktop';
import { QUOTA_NAVIGATION, QUOTA_NAVIGATION_GET, QUOTA_NAVIGATION_ACK, QUOTA_DIALOG_STATE, type QuotaNavigationRequest } from '../shared/quota-navigation';
import {
  AUTO_UPDATE_ACK_COMPLETED_CHANNEL,
  AUTO_UPDATE_CHECK_CHANNEL,
  AUTO_UPDATE_GET_STATE_CHANNEL,
  AUTO_UPDATE_INSTALL_CHANNEL,
  AUTO_UPDATE_STATE_CHANGED_CHANNEL,
  type AutoUpdateState,
} from '../shared/auto-update';
import {
  DASHBOARD_RANGE_CHANGED_CHANNEL,
  DASHBOARD_RANGE_GET_CHANNEL,
  DASHBOARD_RANGE_SET_CHANNEL,
  isDashboardRange,
  type DashboardRange,
} from '../shared/dashboard-range';
import { isThemeMode, type Theme, type ThemeMode } from '../shared/theme';
import { APPEARANCE_GET_CHANNEL, APPEARANCE_SET_CHANNEL, APPEARANCE_INITIALIZE_CHANNEL, APPEARANCE_CHANGED_CHANNEL, isAppearancePreferences, type AppearancePreferences } from '../shared/appearance';
import { APPEARANCE_VISIBILITY_CHANNEL, APPEARANCE_WATCH_VISIBILITY_CHANNEL, APPEARANCE_UNWATCH_VISIBILITY_CHANNEL } from '../shared/appearance';
import {
  LOCALE_CHANGED_CHANNEL,
  LOCALE_GET_CHANNEL,
  LOCALE_SET_CHANNEL,
  type DesktopLocaleState,
} from '../shared/locale';
import type { LocalePreference } from 'quotern-i18n';
import { SHARE_BACKGROUNDS_CHANNEL, type SavedShareBackground, type ShareBackgroundRequest } from '../shared/share-backgrounds';
import {
  TRAY_USAGE_CHANGED_CHANNEL,
  TRAY_USAGE_GET_CHANNEL,
  TRAY_USAGE_MODE_CHANGED_CHANNEL,
  TRAY_USAGE_MODE_GET_CHANNEL,
  TRAY_USAGE_MODE_SET_CHANNEL,
  TRAY_USAGE_SET_CHANNEL,
  isTrayUsageMode,
  type TrayUsageMode,
} from '../shared/tray-usage';
import type { CodexSubscriptionSnapshot } from '../shared/codex-subscription';
import type { ClaudeSubscriptionSnapshot } from '../shared/claude-subscription';
import type { CursorSubscriptionSnapshot } from '../shared/cursor-subscription';
import type { CopilotSubscriptionSnapshot } from '../shared/copilot-subscription';
import type { GrokSubscriptionSnapshot } from '../shared/grok-subscription';
import type { KimiSubscriptionSnapshot } from '../shared/kimi-subscription';
import type { ZcodeSubscriptionSnapshot } from '../shared/zcode-subscription';
import type { AntigravitySubscriptionSnapshot } from '../shared/antigravity-subscription';
import type { QoderSubscriptionSnapshot } from '../shared/qoder-subscription';
import type { MiniMaxSubscriptionSnapshot } from '../shared/minimax-subscription';
import type { DeepSeekSubscriptionSnapshot } from '../shared/deepseek-subscription';
import type { OpenCodeSubscriptionSnapshot } from '../shared/opencode-subscription';
import type { TraeSubscriptionSnapshot } from '../shared/trae-subscription';
import type { WorkBuddySubscriptionSnapshot } from '../shared/workbuddy-subscription';
import {
  PET_CATALOG_CHANNEL,
  PET_COMMAND_CHANNEL,
  PET_EVENT_CHANNEL,
  PET_GET_CHANNEL,
  PET_SET_CHANNEL,
  PET_STATE_CHANNEL,
  PET_SELECT_CHANNEL,
  PET_ENABLE_CHANNEL,
  PET_SELECTION_GET_CHANNEL,
  PET_SELECTION_STATE_CHANNEL,
  type PetCatalogRequest,
  type PetSettingPatch,
  type PetState,
  type PetSelection,
  type PetActivationState,
} from '../shared/pet';

const API_REQUEST_CHANNEL = 'tud:api-request';
const DATA_SYNCED_CHANNEL = 'tud:data-synced';
const OPEN_SETTINGS_CHANNEL = 'app:open-settings';
const RUNTIME_NOTICE_CHANNEL = 'app:runtime-notice';
const OPEN_EXTERNAL_CHANNEL = 'shell:open-external';
const TRAY_POPOVER_RESIZE_CHANNEL = 'tray-popover:resize';
const THEME_GET_CHANNEL = 'theme:get';
const THEME_SET_CHANNEL = 'theme:set';
const THEME_CHANGED_CHANNEL = 'theme:changed';
const AUTOSTART_GET_CHANNEL = 'autostart:get';
const AUTOSTART_SET_CHANNEL = 'autostart:set';
const AUTOSTART_CHANGED_CHANNEL = 'autostart:changed';
const AUTOSTART_GET_HIDDEN_CHANNEL = 'autostart:get-hidden';
const AUTOSTART_SET_HIDDEN_CHANNEL = 'autostart:set-hidden';
const SHARE_CARD_COPY_IMAGE_CHANNEL = 'share-card:copy-image';
const CODEX_SUBSCRIPTION_GET_CHANNEL = 'codex-subscription:get';
const CLAUDE_SUBSCRIPTION_GET_CHANNEL = 'claude-subscription:get';
const CURSOR_SUBSCRIPTION_GET_CHANNEL = 'cursor-subscription:get';
const COPILOT_SUBSCRIPTION_GET_CHANNEL = 'copilot-subscription:get';
const GROK_SUBSCRIPTION_GET_CHANNEL = 'grok-subscription:get';
const KIMI_SUBSCRIPTION_GET_CHANNEL = 'kimi-subscription:get';
const ZCODE_SUBSCRIPTION_GET_CHANNEL = 'zcode-subscription:get';
const ANTIGRAVITY_SUBSCRIPTION_GET_CHANNEL = 'antigravity-subscription:get';
const QODER_SUBSCRIPTION_GET_CHANNEL = 'qoder-subscription:get';
const MINIMAX_SUBSCRIPTION_GET_CHANNEL = 'minimax-subscription:get';
const DEEPSEEK_SUBSCRIPTION_GET_CHANNEL = 'deepseek-subscription:get';
const OPENCODE_SUBSCRIPTION_GET_CHANNEL = 'opencode-subscription:get';
const TRAE_GLOBAL_SUBSCRIPTION_GET_CHANNEL = 'trae-global-subscription:get';
const TRAE_CN_SUBSCRIPTION_GET_CHANNEL = 'trae-cn-subscription:get';
const WORKBUDDY_GLOBAL_SUBSCRIPTION_GET_CHANNEL = 'workbuddy-global-subscription:get';
const WORKBUDDY_MAINLAND_SUBSCRIPTION_GET_CHANNEL = 'workbuddy-mainland-subscription:get';

import { NOTIFICATIONS_GET, NOTIFICATIONS_SET, NOTIFICATIONS_CLEAR, NOTIFICATIONS_CHANGED, NOTIFICATIONS_TEST, NOTIFICATIONS_PREVIEW_SOUND, NOTIFICATION_NAVIGATION, NOTIFICATION_NAVIGATION_GET, NOTIFICATION_NAVIGATION_ACK, type NotificationSettingsState, type NotificationPreferencePatch, type NotificationDelivery, type NotificationSound } from '../shared/notifications';

export interface DesktopTransport {
  invoke(channel: string, ...args: any[]): Promise<any>;
  send(channel: string, ...args: any[]): void;
  on(channel: string, listener: (...args: any[]) => void): void;
  removeListener(channel: string, listener: (...args: any[]) => void): void;
}

export function createTudApi(ipcRenderer: DesktopTransport, platform: NodeJS.Platform) {
async function requestShareBackgrounds(request: ShareBackgroundRequest): Promise<SavedShareBackground[]> {
  try {
    return await ipcRenderer.invoke(SHARE_BACKGROUNDS_CHANNEL, request);
  } catch (error) {
    const message = error instanceof Error ? error.message : '背景图库请求失败，请重试';
    throw new Error(message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''));
  }
}

let appearanceVisibilitySubscribers = 0;
const tudApi = {
  notifications: {
    getState: (): Promise<NotificationSettingsState> => ipcRenderer.invoke(NOTIFICATIONS_GET),
    clear: (): Promise<NotificationSettingsState> => ipcRenderer.invoke(NOTIFICATIONS_CLEAR),
    setPreferences: (patch: NotificationPreferencePatch): Promise<NotificationSettingsState> => ipcRenderer.invoke(NOTIFICATIONS_SET, patch),
    test: (): Promise<NotificationDelivery> => ipcRenderer.invoke(NOTIFICATIONS_TEST),
    previewSound: (sound: NotificationSound): Promise<void> => ipcRenderer.invoke(NOTIFICATIONS_PREVIEW_SOUND, sound),
    onChanged: (callback: (state: NotificationSettingsState) => void) => { const listener = (_event: unknown, state: NotificationSettingsState) => callback(state); ipcRenderer.on(NOTIFICATIONS_CHANGED, listener); return () => ipcRenderer.removeListener(NOTIFICATIONS_CHANGED, listener); },
    getNavigation: (): Promise<SessionNavigation | null> => ipcRenderer.invoke(NOTIFICATION_NAVIGATION_GET),
    acknowledgeNavigation: (id: string): Promise<void> => ipcRenderer.invoke(NOTIFICATION_NAVIGATION_ACK, id),
    onNavigation: (callback: () => void) => { const listener = () => callback(); ipcRenderer.on(NOTIFICATION_NAVIGATION, listener); return () => ipcRenderer.removeListener(NOTIFICATION_NAVIGATION, listener); },
  },
  dshPet: {
    getNavigation: (): Promise<SessionNavigation | null> => ipcRenderer.invoke(DSH_PET_NAVIGATION_GET),
    acknowledgeNavigation: (id: string): Promise<void> => ipcRenderer.invoke(DSH_PET_NAVIGATION_ACK, id),
    onNavigation: (callback: () => void) => { const listener = () => callback(); ipcRenderer.on(DSH_PET_NAVIGATION, listener); return () => ipcRenderer.removeListener(DSH_PET_NAVIGATION, listener); },
    getState: (): Promise<DshPetState> => ipcRenderer.invoke(DSH_PET_GET),
    dispatch: (action: DshPetAction): Promise<unknown> => ipcRenderer.invoke(DSH_PET_ACTION, action),
    onState: (callback: (state: DshPetState) => void) => { const listener = (_event: unknown, state: DshPetState) => callback(state); ipcRenderer.on(DSH_PET_CHANGED, listener); return () => ipcRenderer.removeListener(DSH_PET_CHANGED, listener); },
  },
  version: () => '0.1.0',
  platform,
  quota: {
    testNotification: (): Promise<'shown' | 'requested'> => ipcRenderer.invoke(QUOTA_TEST_NOTIFICATION),
    isShortcutRegistered: (): Promise<boolean> => ipcRenderer.invoke(QUOTA_SHORTCUT_GET),
    getState: (): Promise<QuotaState> => ipcRenderer.invoke(QUOTA_GET),
    refresh: (provider?: string): Promise<QuotaState> => ipcRenderer.invoke(QUOTA_REFRESH, provider),
    authorize: (id: string, secret: string): Promise<void> => ipcRenderer.invoke('quota:authorize', id, secret),
    disconnect: (id: string): Promise<void> => ipcRenderer.invoke('quota:disconnect', id),
    setPreferences: (patch: QuotaPreferencePatch): Promise<QuotaState & { shortcutReleasePending?: true }> => ipcRenderer.invoke(QUOTA_SET, patch),
    onChanged: (callback: (state: QuotaState) => void) => {
      const listener = (_event: unknown, state: QuotaState) => callback(state);
      ipcRenderer.on(QUOTA_CHANGED, listener);
      return () => ipcRenderer.removeListener(QUOTA_CHANGED, listener);
    },
  },

  minimize: () => ipcRenderer.send('window:minimize'),
  toggleMaximize: () => ipcRenderer.send('window:toggle-maximize'),
  close: () => ipcRenderer.send('window:close'),
  showMainWindow: () => ipcRenderer.send('window:show'),
  quit: () => ipcRenderer.send('app:quit'),

  pet: {
    getState: (): Promise<PetState> => ipcRenderer.invoke(PET_GET_CHANNEL),
    select: (target: PetSelection): Promise<PetActivationState> => ipcRenderer.invoke(PET_SELECT_CHANNEL, target),
    setEnabled: (enabled: boolean): Promise<PetActivationState> => ipcRenderer.invoke(PET_ENABLE_CHANNEL, enabled),
    getSelection: (): Promise<PetActivationState> => ipcRenderer.invoke(PET_SELECTION_GET_CHANNEL),
    onSelection: (callback: (state: PetActivationState) => void) => {
      const listener = (_event: unknown, state: PetActivationState) => callback(state);
      ipcRenderer.on(PET_SELECTION_STATE_CHANNEL, listener);
      return () => ipcRenderer.removeListener(PET_SELECTION_STATE_CHANNEL, listener);
    },
    setSettings: (patch: PetSettingPatch): Promise<PetState> => ipcRenderer.invoke(PET_SET_CHANNEL, patch),
    catalog: (request: PetCatalogRequest): Promise<{ ok: boolean; data?: unknown; error?: string }> =>
      ipcRenderer.invoke(PET_CATALOG_CHANNEL, request),
    command: (command: string): void => ipcRenderer.send(PET_COMMAND_CHANNEL, command),
    onState: (callback: (state: PetState) => void) => {
      const listener = (_event: unknown, state: PetState) => callback(state);
      ipcRenderer.on(PET_STATE_CHANNEL, listener);
      return () => ipcRenderer.removeListener(PET_STATE_CHANNEL, listener);
    },
    onEvent: (callback: (event: { type: string; detail?: unknown }) => void) => {
      const listener = (_event: unknown, value: { type: string; detail?: unknown }) => callback(value);
      ipcRenderer.on(PET_EVENT_CHANNEL, listener);
      return () => ipcRenderer.removeListener(PET_EVENT_CHANNEL, listener);
    },
  },

  getAutoUpdateState: (): Promise<AutoUpdateState> =>
    ipcRenderer.invoke(AUTO_UPDATE_GET_STATE_CHANNEL),

  checkForUpdates: (): Promise<AutoUpdateState> =>
    ipcRenderer.invoke(AUTO_UPDATE_CHECK_CHANNEL),

  installDownloadedUpdate: (): Promise<AutoUpdateState> =>
    ipcRenderer.invoke(AUTO_UPDATE_INSTALL_CHANNEL),

  acknowledgeUpdateCompleted: (): Promise<void> =>
    ipcRenderer.invoke(AUTO_UPDATE_ACK_COMPLETED_CHANNEL),

  onAutoUpdateStateChanged: (
    callback: (state: AutoUpdateState) => void,
  ) => {
    const listener = (_event: unknown, state: AutoUpdateState) => callback(state);
    ipcRenderer.on(AUTO_UPDATE_STATE_CHANGED_CHANNEL, listener);
    return () =>
      ipcRenderer.removeListener(AUTO_UPDATE_STATE_CHANGED_CHANNEL, listener);
  },

  copyImageToClipboard: (dataUrl: string): Promise<boolean> =>
    ipcRenderer.invoke(SHARE_CARD_COPY_IMAGE_CHANNEL, dataUrl),
  shareBackgrounds: {
    legacy: (): Promise<SavedShareBackground[]> => requestShareBackgrounds({ operation: 'legacy' }),
  },

  getCodexSubscription: (options?: { forceRefresh?: boolean }): Promise<CodexSubscriptionSnapshot> =>
    ipcRenderer.invoke(CODEX_SUBSCRIPTION_GET_CHANNEL, options),

  getClaudeSubscription: (options?: {
    allowCredentialAccess?: boolean;
    forceRefresh?: boolean;
  }): Promise<ClaudeSubscriptionSnapshot> =>
    ipcRenderer.invoke(CLAUDE_SUBSCRIPTION_GET_CHANNEL, options),

  getCursorSubscription: (): Promise<CursorSubscriptionSnapshot> =>
    ipcRenderer.invoke(CURSOR_SUBSCRIPTION_GET_CHANNEL),

  getCopilotSubscription: (): Promise<CopilotSubscriptionSnapshot> =>
    ipcRenderer.invoke(COPILOT_SUBSCRIPTION_GET_CHANNEL),

  getGrokSubscription: (): Promise<GrokSubscriptionSnapshot> =>
    ipcRenderer.invoke(GROK_SUBSCRIPTION_GET_CHANNEL),

  getKimiSubscription: (options?: { forceRefresh?: boolean }): Promise<KimiSubscriptionSnapshot[]> =>
    ipcRenderer.invoke(KIMI_SUBSCRIPTION_GET_CHANNEL, options),

  getZcodeSubscription: (): Promise<ZcodeSubscriptionSnapshot> =>
    ipcRenderer.invoke(ZCODE_SUBSCRIPTION_GET_CHANNEL),

  getAntigravitySubscription: (): Promise<AntigravitySubscriptionSnapshot> =>
    ipcRenderer.invoke(ANTIGRAVITY_SUBSCRIPTION_GET_CHANNEL),

  getQoderSubscription: (): Promise<QoderSubscriptionSnapshot> =>
    ipcRenderer.invoke(QODER_SUBSCRIPTION_GET_CHANNEL),

  getMiniMaxSubscription: (options?: { forceRefresh?: boolean }): Promise<MiniMaxSubscriptionSnapshot> =>
    ipcRenderer.invoke(MINIMAX_SUBSCRIPTION_GET_CHANNEL, options),

  getDeepSeekSubscription: (options?: { forceRefresh?: boolean }): Promise<DeepSeekSubscriptionSnapshot> =>
    ipcRenderer.invoke(DEEPSEEK_SUBSCRIPTION_GET_CHANNEL, options),

  getOpenCodeSubscription: (options?: { forceRefresh?: boolean }): Promise<OpenCodeSubscriptionSnapshot> =>
    ipcRenderer.invoke(OPENCODE_SUBSCRIPTION_GET_CHANNEL, options),

  getTraeGlobalSubscription: (options?: { forceRefresh?: boolean }): Promise<TraeSubscriptionSnapshot> =>
    ipcRenderer.invoke(TRAE_GLOBAL_SUBSCRIPTION_GET_CHANNEL, options),

  getTraeCnSubscription: (options?: { forceRefresh?: boolean }): Promise<TraeSubscriptionSnapshot> =>
    ipcRenderer.invoke(TRAE_CN_SUBSCRIPTION_GET_CHANNEL, options),

  getWorkBuddyGlobalSubscription: (options?: { forceRefresh?: boolean }): Promise<WorkBuddySubscriptionSnapshot> =>
    ipcRenderer.invoke(WORKBUDDY_GLOBAL_SUBSCRIPTION_GET_CHANNEL, options),

  getWorkBuddyMainlandSubscription: (options?: { forceRefresh?: boolean }): Promise<WorkBuddySubscriptionSnapshot> =>
    ipcRenderer.invoke(WORKBUDDY_MAINLAND_SUBSCRIPTION_GET_CHANNEL, options),


  /** Open http(s) links in the OS default browser. */
  openExternal: (
    url: string,
  ): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke(OPEN_EXTERNAL_CHANNEL, url),

  /**
   * Ask the main process to re-height the tray popover. Main owns the bounds
   * because it also has to re-anchor the window to the tray icon; the renderer
   * only knows how tall its content wants to be.
   */
  resizeTrayPopover: (height: number) =>
    ipcRenderer.send(TRAY_POPOVER_RESIZE_CHANNEL, height),
  getQuotaNavigation: (): Promise<QuotaNavigationRequest | null> => ipcRenderer.invoke(QUOTA_NAVIGATION_GET),
  acknowledgeQuotaNavigation: (requestId: string): Promise<void> => ipcRenderer.invoke(QUOTA_NAVIGATION_ACK, requestId),
  setQuotaDialogOpen: (open: boolean): Promise<void> => ipcRenderer.invoke(QUOTA_DIALOG_STATE, open),
  onQuotaNavigation: (callback: () => void) => {
    const listener = () => callback(); ipcRenderer.on(QUOTA_NAVIGATION, listener);
    return () => ipcRenderer.removeListener(QUOTA_NAVIGATION, listener);
  },

  getDashboardRange: (): Promise<DashboardRange> =>
    ipcRenderer.invoke(DASHBOARD_RANGE_GET_CHANNEL),

  getLegacyDisplayPreferences: (): Promise<Record<string, string>> =>
    ipcRenderer.invoke('renderer-preferences:legacy'),

  setDashboardRange: (range: DashboardRange): Promise<DashboardRange> =>
    ipcRenderer.invoke(DASHBOARD_RANGE_SET_CHANNEL, range),

  onDashboardRange: (callback: (range: DashboardRange) => void) => {
    const listener = (_event: unknown, range: unknown) => {
      if (isDashboardRange(range)) callback(range);
    };
    ipcRenderer.on(DASHBOARD_RANGE_CHANGED_CHANNEL, listener);
    return () => ipcRenderer.removeListener(DASHBOARD_RANGE_CHANGED_CHANNEL, listener);
  },

  getTheme: (): Promise<{ mode: ThemeMode; resolved: Theme }> =>
    ipcRenderer.invoke(THEME_GET_CHANNEL),

  getAppearance: (): Promise<AppearancePreferences | null> => ipcRenderer.invoke(APPEARANCE_GET_CHANNEL),
  setAppearance: (value: AppearancePreferences): Promise<AppearancePreferences> => ipcRenderer.invoke(APPEARANCE_SET_CHANNEL, value),
  initializeAppearance: (value: AppearancePreferences): Promise<AppearancePreferences> => ipcRenderer.invoke(APPEARANCE_INITIALIZE_CHANNEL, value),
  onAppearanceChanged: (callback: (value: AppearancePreferences) => void) => {
    const listener = (_event: unknown, value: unknown) => { if (isAppearancePreferences(value)) callback(value); };
    ipcRenderer.on(APPEARANCE_CHANGED_CHANNEL, listener);
    return () => ipcRenderer.removeListener(APPEARANCE_CHANGED_CHANNEL, listener);
  },
  onAppearanceVisibilityChanged: (callback: (visible: boolean) => void) => {
    let active = true;
    const listener = (_event: unknown, visible: unknown) => { if (typeof visible === 'boolean') callback(visible); };
    ipcRenderer.on(APPEARANCE_VISIBILITY_CHANNEL, listener);
    appearanceVisibilitySubscribers++;
    ipcRenderer.send(APPEARANCE_WATCH_VISIBILITY_CHANNEL);
    return () => {
      if (!active) return;
      active = false;
      ipcRenderer.removeListener(APPEARANCE_VISIBILITY_CHANNEL, listener);
      if (--appearanceVisibilitySubscribers === 0) ipcRenderer.send(APPEARANCE_UNWATCH_VISIBILITY_CHANNEL);
    };
  },

  getLocalePreference: (): Promise<DesktopLocaleState> =>
    ipcRenderer.invoke(LOCALE_GET_CHANNEL),

  setLocalePreference: (preference: LocalePreference): Promise<void> =>
    ipcRenderer.invoke(LOCALE_SET_CHANNEL, preference),

  onLocaleChanged: (callback: (state: DesktopLocaleState) => void) => {
    const listener = (_event: unknown, state: DesktopLocaleState) => callback(state);
    ipcRenderer.on(LOCALE_CHANGED_CHANNEL, listener);
    return () => ipcRenderer.removeListener(LOCALE_CHANGED_CHANNEL, listener);
  },

  setThemeMode: (mode: ThemeMode) =>
    ipcRenderer.send(THEME_SET_CHANNEL, mode),

  onThemeChanged: (
    callback: (state: { mode: ThemeMode; resolved: Theme }) => void,
  ) => {
    const listener = (
      _event: unknown,
      state: { mode: ThemeMode; resolved: Theme },
    ) => {
      if (isThemeMode(state?.mode) && (state.resolved === 'light' || state.resolved === 'dark')) {
        callback(state);
      }
    };
    ipcRenderer.on(THEME_CHANGED_CHANNEL, listener);
    return () => ipcRenderer.removeListener(THEME_CHANGED_CHANNEL, listener);
  },

  getOpenAtLogin: (): Promise<boolean> =>
    ipcRenderer.invoke(AUTOSTART_GET_CHANNEL),

  setOpenAtLogin: (enabled: boolean): Promise<boolean> =>
    ipcRenderer.invoke(AUTOSTART_SET_CHANNEL, enabled),

  onOpenAtLoginChanged: (callback: (enabled: boolean) => void) => {
    const listener = (_event: unknown, enabled: boolean) => callback(enabled);
    ipcRenderer.on(AUTOSTART_CHANGED_CHANNEL, listener);
    return () => ipcRenderer.removeListener(AUTOSTART_CHANGED_CHANNEL, listener);
  },

  getLaunchHidden: (): Promise<boolean> =>
    ipcRenderer.invoke(AUTOSTART_GET_HIDDEN_CHANNEL),

  setLaunchHidden: (hidden: boolean): Promise<boolean> =>
    ipcRenderer.invoke(AUTOSTART_SET_HIDDEN_CHANNEL, hidden),

  getShowTrayUsage: (): Promise<boolean> =>
    ipcRenderer.invoke(TRAY_USAGE_GET_CHANNEL),

  setShowTrayUsage: (enabled: boolean): Promise<boolean> =>
    ipcRenderer.invoke(TRAY_USAGE_SET_CHANNEL, enabled),

  getTrayUsageMode: (): Promise<TrayUsageMode> =>
    ipcRenderer.invoke(TRAY_USAGE_MODE_GET_CHANNEL),

  setTrayUsageMode: (mode: TrayUsageMode): Promise<TrayUsageMode> =>
    ipcRenderer.invoke(TRAY_USAGE_MODE_SET_CHANNEL, mode),

  onTrayUsageModeChanged: (callback: (mode: TrayUsageMode) => void) => {
    const listener = (_event: unknown, mode: unknown) => {
      if (isTrayUsageMode(mode)) callback(mode);
    };
    ipcRenderer.on(TRAY_USAGE_MODE_CHANGED_CHANNEL, listener);
    return () => ipcRenderer.removeListener(TRAY_USAGE_MODE_CHANGED_CHANNEL, listener);
  },

  onTrayUsageChanged: (callback: (enabled: boolean) => void) => {
    const listener = (_event: unknown, enabled: unknown) => {
      if (typeof enabled === 'boolean') {
        callback(enabled);
      }
    };
    ipcRenderer.on(TRAY_USAGE_CHANGED_CHANNEL, listener);
    return () => ipcRenderer.removeListener(TRAY_USAGE_CHANGED_CHANNEL, listener);
  },


  /**
   * Returns an unsubscribe function. Always prefer this over leaking
   * listeners across re-renders.
   */
  onMaximized: (callback: (isMaximized: boolean) => void) => {
    const listener = (_event: unknown, isMaximized: boolean) =>
      callback(Boolean(isMaximized));
    ipcRenderer.on('window:is-maximized', listener);
    return () => ipcRenderer.removeListener('window:is-maximized', listener);
  },

  api: {
    /**
     * In-process local-api call. `path` looks like `/functions/tud-usage-daily?days=7`.
     * Returns `{ status, body }` where `body` is the envelope JSON.
     */
    request: (
      path: string,
      init?: {
        method?: string;
        body?: string;
        headers?: Record<string, string>;
      },
    ): Promise<{ status: number; body: unknown }> =>
      ipcRenderer.invoke(API_REQUEST_CHANNEL, path, init),
  },

  onDataSynced: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on(DATA_SYNCED_CHANNEL, listener);
    return () => ipcRenderer.removeListener(DATA_SYNCED_CHANNEL, listener);
  },

  /**
   * Main → renderer: tray menu asks to open settings.
   * Optional `tab` selects the settings panel section.
   */
  onOpenSettings: (
    callback: (detail?: OpenSettingsDetail) => void,
  ) => {
    let active = true;
    let lastOpened = -1;
    const listener = () => {
      void ipcRenderer.invoke('settings:navigation-get').then((request: { requestId: number; detail: unknown } | null) => {
        if (!active || !request || request.requestId <= lastOpened) return;
        lastOpened = request.requestId;
        callback(parseOpenSettingsDetail(request.detail));
        return ipcRenderer.invoke('settings:navigation-ack', request.requestId);
      }).catch(() => {});
    };
    ipcRenderer.on(OPEN_SETTINGS_CHANNEL, listener);
    listener();
    return () => {
      active = false;
      ipcRenderer.removeListener(OPEN_SETTINGS_CHANNEL, listener);
    };
  },

  onRuntimeNotice: (
    callback: (detail: { kind: 'config-reset'; tokenSalvaged: boolean }) => void,
  ) => {
    const listener = (_event: unknown, detail: unknown) => {
      if (!detail || typeof detail !== 'object') return;
      const raw = detail as { kind?: unknown; tokenSalvaged?: unknown };
      if (raw.kind !== 'config-reset') return;
      callback({
        kind: 'config-reset',
        tokenSalvaged: raw.tokenSalvaged === true,
      });
    };
    ipcRenderer.on(RUNTIME_NOTICE_CHANNEL, listener);
    return () => ipcRenderer.removeListener(RUNTIME_NOTICE_CHANNEL, listener);
  },
};

return tudApi;
}

export type TudApi = ReturnType<typeof createTudApi>;
