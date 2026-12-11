import { useEffect, useState } from 'react';
import { Bell, CreditCard, Database, Info, Palette, PawPrint, Plug, Settings } from 'lucide-react';
import { NotificationSettings } from './NotificationSettings';
import { LocalBackupPanel } from '../../../../../packages/dashboard/src/components/LocalBackupPanel';
import { UsageRecoveryPanel } from '../../../../../packages/dashboard/src/components/UsageRecoveryPanel';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Label,
  ListBox,
  Radio,
  RadioGroup,
  Select,
  Tabs,
  ToastQueue,
} from '@heroui/react';
import {
  getLatestUpdateVersion,
  getUpdateToolbarAction,
  PORTABLE_RELEASES_URL,
  updateDownloadPercent,
  type AutoUpdateState,
} from '../../shared/auto-update';
import { resolveAutoUpdateStateForUi } from '@/lib/mock-portable-update';
import { isTrayUsageMode, type TrayUsageMode } from '../../shared/tray-usage';
import {
  fetchConfig,
  type TudConfigView,
} from '@/lib/api';
import { AboutContent } from '@/components/AboutContent';
import { AppToastProvider } from './AppToastProvider';
import { StatusBanner } from '../../../../../packages/dashboard/src/components/StatusBanner';
import { PetSettingsCard } from '@/components/PetSettingsCard';
import type { PetSettingsRequest } from '../../shared/settings-navigation';
import { useLocalePreference } from '@/hooks/useLocalePreference';
import { useTranslation } from 'quotern-i18n/react';
import { LanguagePreferenceControl } from '../../../../../packages/dashboard/src/components/LanguagePreferenceControl';
import { ThemePreferenceControl } from '../../../../../packages/dashboard/src/components/ThemePreferenceControl';
import { AgentIntegrationSettings } from '../../../../../packages/dashboard/src/components/AgentIntegrationSettings';
import { useTheme } from '@/hooks/useTheme';
import { useTokenUnitMode } from '../../../../../packages/dashboard/src/hooks/useTokenUnitMode';
import { useNarrowSettings } from '../../../../../packages/dashboard/src/hooks/useNarrowSettings';
import { QuotaSettings } from './QuotaSettings';
import { SettingsHelpPopover } from './SettingsHelpPopover';
import { FilterSelectPopover } from './FilterMenu';

import {
  getDefaultSettingsTab,
  type SettingsTabId,
} from '@/lib/shell-events';

type DesktopSettingsTabId = SettingsTabId;

const TAB_ITEMS = [
  { id: 'appearance', labelKey: 'desktop.settings.tabs.appearance', Icon: Palette },
  { id: 'pet', labelKey: 'desktop.pet.tab', Icon: PawPrint },
  { id: 'subscription', labelKey: 'settings.tabs.subscription', Icon: CreditCard },
  { id: 'notifications', labelKey: 'notifications.title', Icon: Bell },
  { id: 'integrations', labelKey: 'agent.title', Icon: Plug },
  { id: 'data', labelKey: 'desktop.settings.tabs.data', Icon: Database },
  { id: 'app', labelKey: 'settings.tabs.app', Icon: Settings },
  { id: 'about', labelKey: 'settings.tabs.about', Icon: Info },
] as const;

export function SettingsPanel({
  activeTab,
  onTabChange,
  petRequest,
}: {
  activeTab?: DesktopSettingsTabId;
  onTabChange?: (tab: DesktopSettingsTabId) => void;
  petRequest?: PetSettingsRequest;
} = {}) {
  const [toastQueue] = useState(
    () => new ToastQueue({ maxVisibleToasts: 1 }),
  );
  const { t } = useTranslation();
  const isWindows = window.tud?.platform === 'win32';
  const [uncontrolledTab, setUncontrolledTab] =
    useState<DesktopSettingsTabId>(getDefaultSettingsTab);
  const tab = activeTab ?? uncontrolledTab;
  const setTab = onTabChange ?? setUncontrolledTab;
  const items = TAB_ITEMS.filter(({ id }) => id !== 'pet' || isWindows);
  const panels = {
    pet: <PetSettingsCard request={petRequest} />,
    subscription: <QuotaSettings />,
    notifications: <NotificationSettings />,
    appearance: <AppearanceSettingsPanel />,
    integrations: <AgentIntegrationSettings />,
    data: <DataSettingsPanel />,
    app: <AppSettingsPanel />,
    about: <AboutContent />,
  };

  const { narrow, listRef } = useNarrowSettings(tab);
  return (
    <div className="flex min-h-0 w-full flex-1 flex-col">
      <AppToastProvider queue={toastQueue} />
      <Tabs
        orientation={narrow ? 'horizontal' : 'vertical'}
        className="min-h-0 w-full flex-1 gap-0"
        selectedKey={tab}
        onSelectionChange={(key) => setTab(String(key) as DesktopSettingsTabId)}
      >
        <Tabs.List
          ref={listRef}
          aria-label={t('settings.tabs.category')}
          className={narrow
            ? 'relative w-full min-w-0 shrink-0 gap-1 overflow-x-auto overscroll-contain rounded-none border-b border-separator bg-surface-secondary/50 p-1'
            : 'relative w-32 shrink-0 gap-2 overflow-y-auto overscroll-contain border-e border-separator bg-surface-secondary/50 p-2.5 sm:w-44 sm:py-4'}
        >
          {items.map(({ id, labelKey, Icon }) => (
            <Tabs.Tab
              className="group h-auto min-h-10 max-sm:!w-auto sm:min-h-12 shrink-0 justify-start gap-2 rounded-lg px-2.5 py-2 text-start leading-snug text-foreground hover:bg-default/60 hover:opacity-100 aria-selected:font-semibold aria-selected:text-foreground"
              id={id}
              key={id}
            >
              <Tabs.Indicator className="rounded-lg bg-accent/10 shadow-none motion-reduce:transition-none" />
              <Icon className="hidden sm:block size-4 shrink-0 text-muted group-aria-selected:text-accent" aria-hidden="true" />
              <span className="min-w-0 max-sm:whitespace-nowrap sm:wrap-break-word">{t(labelKey)}</span>
            </Tabs.Tab>
          ))}
        </Tabs.List>

        {items.map(({ id, labelKey }) => (
          <Tabs.Panel
            className="ms-0 min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-4 pb-8 text-start sm:px-6 sm:pt-5"
            id={id}
            key={id}
          >
            {tab === id && (
              <div className="panel-arrival">
                {id !== 'integrations' && id !== 'notifications' && (
                  <h2 className="mb-4 text-lg font-semibold text-foreground">{t(labelKey)}</h2>
                )}
                {panels[id]}
              </div>
            )}
          </Tabs.Panel>
        ))}
      </Tabs>
    </div>
  );
}

function AppearanceSettingsPanel() {
  const { t, i18n } = useTranslation();
  const { theme, themeMode, setThemeMode } = useTheme();
  const { preference, systemLocale, locale, setPreference } = useLocalePreference();
  const [tokenUnitMode, setTokenUnitMode] = useTokenUnitMode();
  const hideTokenUnit = (i18n.resolvedLanguage ?? locale).toLowerCase().startsWith('en');
  const [localeError, setLocaleError] = useState(false);

  return (
    <div className="flex flex-col gap-5">
      <Card variant="tertiary" className="rounded-xl shadow-none">
        <Card.Content>
          <LanguagePreferenceControl
            value={preference}
            systemLocale={systemLocale}
            onChange={(next) => {
              setLocaleError(false);
              void setPreference(next).catch((reason) => {
                console.error('[quotern-desktop] failed to persist locale:', reason);
                setLocaleError(true);
              });
            }}
          />
        </Card.Content>
      </Card>
      {localeError && <StatusBanner tone="error" title={t('settings.language.saveFailed')} />}
      <Card variant="tertiary" className="rounded-xl shadow-none">
        <Card.Content>
          <ThemePreferenceControl value={themeMode} theme={theme} onChange={setThemeMode} />
        </Card.Content>
      </Card>
      {!hideTokenUnit && (
        <Card variant="tertiary" className="rounded-xl shadow-none">
          <Card.Content>
            <RadioGroup
              name="token-unit-mode"
              value={tokenUnitMode}
              variant="secondary"
              onChange={(next) => {
                if (next !== 'localized' && next !== 'international') return;
                if (next === tokenUnitMode) return;
                setTokenUnitMode(next);
              }}
            >
              <div className="flex items-center gap-1">
                <Label>{t('settings.tokenUnit.label')}</Label>
                <SettingsHelpPopover title={t('settings.tokenUnit.label')}>
                  <p>{t('settings.tokenUnit.description')}</p>
                </SettingsHelpPopover>
              </div>
              <Radio value="localized">
                <Radio.Content>
                  <Radio.Control>
                    <Radio.Indicator />
                  </Radio.Control>
                  {t('settings.tokenUnit.localized')}
                </Radio.Content>
              </Radio>
              <Radio value="international">
                <Radio.Content>
                  <Radio.Control>
                    <Radio.Indicator />
                  </Radio.Control>
                  {t('settings.tokenUnit.international')}
                </Radio.Content>
              </Radio>
            </RadioGroup>
          </Card.Content>
        </Card>
      )}
    </div>
  );
}

function AppSettingsPanel() {
  const { t } = useTranslation();
  const cliMode = true;
  const isMac = window.tud?.platform === 'darwin';
  const [openAtLogin, setOpenAtLogin] = useState(true);
  const [autostartLoading, setAutostartLoading] = useState(true);
  const [autostartError, setAutostartError] = useState<string | null>(null);
  const [launchHidden, setLaunchHidden] = useState(true);
  const [showTrayUsage, setShowTrayUsage] = useState(true);
  const [trayUsageMode, setTrayUsageMode] = useState<TrayUsageMode>('both');
  const [trayUsageLoading, setTrayUsageLoading] = useState(true);
  const [trayUsageError, setTrayUsageError] = useState<string | null>(null);
  useEffect(() => window.tud.onOpenAtLoginChanged?.((enabled) => {
    setOpenAtLogin(enabled);
    setAutostartError(null);
  }), []);
  useEffect(() => {
    let cancelled = false;
    setAutostartLoading(true);
    void window.tud
      .getOpenAtLogin()
      .then((value) => {
        if (!cancelled) {
          setOpenAtLogin(value);
          setAutostartError(null);
        }
      })
      .then(() => {
        if (cancelled) return;
        return window.tud.getLaunchHidden().then((value) => {
          if (!cancelled) setLaunchHidden(value);
        });
      })
      .catch((e) => {
        if (!cancelled) {
          console.error('[quotern-desktop] failed to load autostart settings:', e);
          setAutostartError('settings.autostart.loadFailed');
        }
      })
      .finally(() => {
        if (!cancelled) setAutostartLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const onOpenAtLoginChange = async (next: boolean) => {
    const prev = openAtLogin;
    setOpenAtLogin(next);
    setAutostartError(null);
    try {
      await window.tud.setOpenAtLogin(next);
    } catch (e) {
      setOpenAtLogin(prev);
      console.error('[quotern-desktop] failed to update autostart:', e);
      setAutostartError('settings.autostart.updateFailed');
    }
  };

  const onLaunchHiddenChange = async (next: boolean) => {
    const prev = launchHidden;
    setLaunchHidden(next);
    try {
      await window.tud.setLaunchHidden(next);
    } catch (e) {
      setLaunchHidden(prev);
      console.error('[quotern-desktop] failed to update quiet launch:', e);
      setAutostartError('settings.autostart.hiddenUpdateFailed');
    }
  };

  useEffect(() => {
    let cancelled = false;
    if (isMac && typeof window.tud?.getShowTrayUsage === 'function') {
      setTrayUsageLoading(true);
      void Promise.all([
        window.tud.getShowTrayUsage(),
        window.tud.getTrayUsageMode(),
      ])
        .then(([enabled, mode]) => {
          if (!cancelled) {
            setShowTrayUsage(enabled);
            setTrayUsageMode(mode);
            setTrayUsageError(null);
          }
        })
        .catch((e) => {
          if (!cancelled) {
            console.error('[quotern-desktop] failed to load tray usage settings:', e);
            setTrayUsageError('settings.tray.loadFailed');
          }
        })
        .finally(() => {
          if (!cancelled) setTrayUsageLoading(false);
        });
    } else {
      setTrayUsageLoading(false);
    }
    return () => {
      cancelled = true;
    };
  }, [isMac]);

  const onShowTrayUsageChange = async (next: boolean) => {
    const prev = showTrayUsage;
    setShowTrayUsage(next);
    setTrayUsageError(null);
    try {
      await window.tud.setShowTrayUsage(next);
    } catch (e) {
      setShowTrayUsage(prev);
      console.error('[quotern-desktop] failed to update tray usage:', e);
      setTrayUsageError('settings.tray.updateFailed');
    }
  };

  const onTrayUsageModeChange = async (next: TrayUsageMode) => {
    const prev = trayUsageMode;
    setTrayUsageMode(next);
    setTrayUsageError(null);
    try {
      await window.tud.setTrayUsageMode(next);
    } catch (e) {
      setTrayUsageMode(prev);
      console.error('[quotern-desktop] failed to update tray display mode:', e);
      setTrayUsageError('settings.tray.modeUpdateFailed');
    }
  };

  return (
    <div className="flex flex-col gap-5">
      {autostartError && (
        <StatusBanner tone="error" title={t(autostartError)} />
      )}
      {trayUsageError && (
        <StatusBanner tone="error" title={t(trayUsageError)} />
      )}

      {cliMode && (
        <div className="flex flex-col gap-2">
          <Checkbox
            id="desktop-open-at-login"
            isDisabled={autostartLoading}
            isSelected={openAtLogin}
            onChange={(checked) => {
              void onOpenAtLoginChange(checked);
            }}
          >
            <Checkbox.Content>
              <Checkbox.Control>
                <Checkbox.Indicator />
              </Checkbox.Control>
              {t('settings.autostart.enable')}
            </Checkbox.Content>
          </Checkbox>
          {openAtLogin && (
            <>
              <Checkbox
                id="desktop-launch-hidden"
                isDisabled={autostartLoading}
                isSelected={launchHidden}
                onChange={(checked) => {
                  void onLaunchHiddenChange(checked);
                }}
              >
                <Checkbox.Content>
                  <Checkbox.Control>
                    <Checkbox.Indicator />
                  </Checkbox.Control>
                  {t('settings.autostart.hidden')}
                </Checkbox.Content>
              </Checkbox>
              {launchHidden && (
                <p className="text-xs text-muted">
                  {t('settings.autostart.hiddenHint')}
                </p>
              )}
            </>
          )}
          {isMac && (
            <>
              <Checkbox
                id="desktop-show-tray-usage"
                isDisabled={trayUsageLoading}
                isSelected={showTrayUsage}
                onChange={(checked) => {
                  void onShowTrayUsageChange(checked);
                }}
              >
                <Checkbox.Content>
                  <Checkbox.Control>
                    <Checkbox.Indicator />
                  </Checkbox.Control>
                  {t('settings.tray.enable')}
                </Checkbox.Content>
              </Checkbox>
              {showTrayUsage && (
                <div className="mt-2 max-w-xs pl-4">
                  <Select
                    aria-label={t('settings.tray.modeAria')}
                    isDisabled={trayUsageLoading}
                    value={trayUsageMode}
                    variant="secondary"
                    onChange={(value) => {
                      if (isTrayUsageMode(value)) {
                        void onTrayUsageModeChange(value);
                      }
                    }}
                  >
                    <Label>{t('settings.tray.modeLabel')}</Label>
                    <Select.Trigger>
                      <Select.Value>{({ selectedText }) => selectedText}</Select.Value>
                      <Select.Indicator />
                    </Select.Trigger>
                    <FilterSelectPopover>
                      <ListBox aria-label={t('settings.tray.modeListAria')}>
                        <ListBox.Item id="both" textValue={t('settings.tray.both')}>
                          {t('settings.tray.both')}
                          <ListBox.ItemIndicator />
                        </ListBox.Item>
                        <ListBox.Item id="tokens" textValue={t('settings.tray.tokens')}>
                          {t('settings.tray.tokens')}
                          <ListBox.ItemIndicator />
                        </ListBox.Item>
                        <ListBox.Item id="cost" textValue={t('settings.tray.cost')}>
                          {t('settings.tray.cost')}
                          <ListBox.ItemIndicator />
                        </ListBox.Item>
                        <ListBox.Item id="quota" textValue={t('desktop.quota.menuBar')}>
                          {t('desktop.quota.menuBar')}<ListBox.ItemIndicator />
                        </ListBox.Item>
                      </ListBox>
                    </FilterSelectPopover>
                  </Select>
                </div>
              )}
            </>
          )}
        </div>
      )}

      <AutoUpdateSettings />
    </div>
  );
}

function DataSettingsPanel() {
  const { t } = useTranslation();
  const { locale } = useLocalePreference();
  const [config, setConfig] = useState<TudConfigView | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchConfig()
      .then((data) => {
        if (!cancelled) setConfig(data);
      })
      .catch((reason) => {
        if (!cancelled) {
          console.error('[quotern-desktop] failed to load config:', reason);
          setError(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="flex flex-col gap-5">
      <LocalBackupPanel />
      <UsageRecoveryPanel />
      {error && <StatusBanner tone="error" title={t('settings.loadConfigFailed')} />}
      {config && (
        <Card variant="tertiary" className="rounded-xl shadow-none">
          <Card.Header>
            <Card.Title>{t('settings.device.title')}</Card.Title>
          </Card.Header>
          <Card.Content className="flex flex-col gap-2 text-sm">
            <InfoRow label={t('settings.device.id')} value={config.deviceId} />
            <InfoRow
              label={t('settings.device.statsSince')}
              value={config.statsSince.slice(0, 19).replace('T', ' ')}
            />
            <InfoRow
              label={t('settings.device.lastSync')}
              value={
                config.lastSyncAt
                  ? new Date(config.lastSyncAt).toLocaleString(locale)
                  : t('settings.device.never')
              }
            />
          </Card.Content>
        </Card>
      )}
    </div>
  );
}

function AutoUpdateSettings() {
  const { t } = useTranslation();
  const [state, setState] = useState<AutoUpdateState | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [installPending, setInstallPending] = useState(false);
  const [readAttempt, setReadAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let receivedEvent = false;
    const unsubscribe = window.tud.onAutoUpdateStateChanged((next) => {
      receivedEvent = true;
      if (!cancelled) {
        setState(resolveAutoUpdateStateForUi(next));
        if (next.status !== 'error') setActionError(null);
      }
    });
    void window.tud
      .getAutoUpdateState()
      .then((next) => {
        if (!cancelled && !receivedEvent) {
          setState(resolveAutoUpdateStateForUi(next));
        }
      })
      .catch((reason) => {
        if (!cancelled && !receivedEvent) {
          console.error('[quotern-desktop] failed to read update state:', reason);
          setActionError('settings.update.readFailed');
        }
      });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [readAttempt]);

  const check = async () => {
    setActionError(null);
    try {
      setState(resolveAutoUpdateStateForUi(await window.tud.checkForUpdates()));
    } catch (reason) {
      console.error('[quotern-desktop] failed to check updates:', reason);
      setActionError('settings.update.checkFailed');
    }
  };

  const install = async () => {
    setActionError(null);
    setInstallPending(true);
    try {
      await window.tud.installDownloadedUpdate();
    } catch (reason) {
      console.error('[quotern-desktop] failed to install update:', reason);
      setActionError('settings.update.installFailed');
    } finally {
      setInstallPending(false);
    }
  };

  const openPortableReleases = async () => {
    setActionError(null);
    try {
      const result = await window.tud.openExternal(PORTABLE_RELEASES_URL);
      if (!result.ok) {
        console.error('[quotern-desktop] failed to open releases:', result.message);
        setActionError('settings.update.openReleasesFailed');
      }
    } catch (reason) {
      console.error('[quotern-desktop] failed to open releases:', reason);
      setActionError('settings.update.openReleasesFailed');
    }
  };

  const status = state?.status ?? 'idle';
  const busy =
    status === 'checking' ||
    status === 'downloading' ||
    status === 'downloaded' ||
    status === 'installing';
  const messageKey = !state ? (actionError ? null : 'settings.update.loading')
    : status === 'manual' ? 'desktop.update.manualHint'
    : status === 'unsupported' ? 'settings.update.unsupported'
    : status === 'checking' ? 'settings.update.checking'
    : status === 'available' ? 'settings.update.available'
    : status === 'idle' ? 'settings.update.idle'
    : null;
  const message = messageKey ? t(messageKey) : null;
  const latestVersion = getLatestUpdateVersion(state);
  const error = actionError ? t(actionError) : status === 'error' ? t('settings.update.retry') : null;
  // Check failures can be retried with the persistent check button.
  const updateAction = status === 'error' ? null : getUpdateToolbarAction(state);
  const updateActionLabel = status === 'manual' ? t('desktop.update.openDownloads')
    : status === 'available' ? t('settings.update.available')
    : status === 'downloading' ? state?.percent == null
      ? t('settings.update.downloading')
      : t('settings.update.downloadPercent', { percent: updateDownloadPercent(state?.percent) })
    : status === 'downloaded' ? t('settings.update.restart')
    : status === 'installing' ? t('settings.update.restarting')
    : updateAction?.label;

  return (
    <Card className="rounded-xl shadow-none" variant="tertiary">
      <Card.Header>
        <div className="flex w-full items-center justify-between gap-4">
          <Card.Title>{t('settings.update.title')}</Card.Title>
          <div className="flex shrink-0 items-center gap-2">
            {!state && actionError ? <Button
              className="shrink-0"
              onPress={() => {
                setActionError(null);
                setReadAttempt((attempt) => attempt + 1);
              }}
              size="sm"
              variant="outline"
            >
              {t('settings.update.retry')}
            </Button> : status !== 'manual' && <Button
              className="shrink-0"
              isDisabled={!state || status === 'unsupported' || busy || installPending}
              isPending={status === 'checking'}
              onPress={() => {
                void check();
              }}
              size="sm"
              variant="outline"
            >
              {t('settings.update.check')}
            </Button>}
            {updateAction && (
              <Button
                aria-busy={installPending || updateAction.request === null}
                className="shrink-0"
                isDisabled={installPending || updateAction.request === null}
                onPress={() => {
                  if (updateAction.request === 'install') void install();
                  if (updateAction.request === 'open-releases') void openPortableReleases();
                }}
                size="sm"
                variant="primary"
              >
                {updateActionLabel}
              </Button>
            )}
          </div>
        </div>
      </Card.Header>
      <Card.Content className="flex flex-col gap-3">
        <InfoRow
          label={t('settings.update.current')}
          value={`v${state?.currentVersion ?? '—'}`}
        />
        {latestVersion && (
          <InfoRow label={t('settings.update.latest')} value={`v${latestVersion}`} />
        )}

        {error && (
          <Alert status="danger">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>{t('settings.update.failed')}</Alert.Title>
              <Alert.Description>{error}</Alert.Description>
            </Alert.Content>
          </Alert>
        )}

        {message && status === 'available' ? (
          <p className="text-xs text-muted">
            {t('settings.update.portableHint')}{' '}
            <button
              className="text-[#1e80ff] underline-offset-2 hover:underline"
              onClick={() => {
                void openPortableReleases();
              }}
              type="button"
            >
              {t('settings.update.releases')}
            </button>
          </p>
        ) : message ? (
          <p className="text-xs text-muted">{message}</p>
        ) : null}
      </Card.Content>
    </Card>
  );
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-4 text-sm">
      <span className="text-muted">{label}</span>
      <span className="break-all text-right font-mono text-xs">{value}</span>
    </div>
  );
}
