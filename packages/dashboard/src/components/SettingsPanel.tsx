import { useEffect, useState } from 'react';
import { CreditCard, Database, Info, Palette, Plug } from 'lucide-react';
import {
  Label,
  Radio,
  RadioGroup,
  Skeleton,
  Surface,
  Tabs,
  ToastQueue,
} from '@heroui/react';
import {
  fetchConfig,
  type TudConfigView,
} from '@/lib/api';
import { AboutContent } from '@/components/AboutContent';
import { AppToastRegion } from './AppToastRegion';
import { HelpPopover } from './HelpPopover';
import { LanguagePreferenceControl } from '@/components/LanguagePreferenceControl';
import { ThemePreferenceControl } from '@/components/ThemePreferenceControl';
import { AgentIntegrationSettings } from './AgentIntegrationSettings';
import { AccountAlertsSettings } from './AccountAlertsControl';
import { LocalBackupPanel } from './LocalBackupPanel';
import { UsageRecoveryPanel } from './UsageRecoveryPanel';
import { StatusBanner } from './StatusBanner';
import { useTokenUnitMode } from '../hooks/useTokenUnitMode';
import { useNarrowSettings } from '../hooks/useNarrowSettings';
import { useLocalePreference } from '@/hooks/useLocalePreference';
import { useQuotaState } from '@/hooks/useQuotaState';
import { useTheme } from '@/hooks/useTheme';
import { isDemoMode } from '@/lib/demo-runtime';
import { useTranslation } from 'quotern-i18n/react';
import { registerMessages } from 'quotern-i18n';
import { settingsMessages } from '../i18n/settings-messages';
import {
  type SettingsTabId,
} from '@/lib/shell-events';

registerMessages(settingsMessages);

const TAB_ITEMS = [
  { id: 'appearance', labelKey: 'settings.tabs.general', Icon: Palette },
  { id: 'subscription', labelKey: 'settings.tabs.subscription', Icon: CreditCard },
  { id: 'integrations', labelKey: 'agent.title', Icon: Plug },
  { id: 'data', labelKey: 'settings.tabs.data', Icon: Database },
  { id: 'about', labelKey: 'settings.tabs.about', Icon: Info },
] as const;

export function SettingsPanel({
  activeTab,
  onTabChange,
}: {
  activeTab?: SettingsTabId;
  onTabChange?: (tab: SettingsTabId) => void;
} = {}) {
  const [toastQueue] = useState(
    () => new ToastQueue({ maxVisibleToasts: 1 }),
  );
  const { t } = useTranslation();
  const [uncontrolledTab, setUncontrolledTab] = useState<SettingsTabId>('appearance');
  const tab = activeTab ?? uncontrolledTab;
  const setTab = onTabChange ?? setUncontrolledTab;

  // Keep existing settings events pointing to their corresponding section.
  const requestedTab = tab === 'app' ? 'appearance' : tab === 'sync' ? 'data' : tab;
  const demo = isDemoMode();
  const resolvedTab = demo && (requestedTab === 'integrations' || requestedTab === 'subscription') ? 'appearance' : requestedTab;
  const items = TAB_ITEMS.filter(({ id }) => !demo || (id !== 'integrations' && id !== 'subscription'));
  const panels = {
    appearance: <GeneralSettingsPanel />,
    subscription: <SubscriptionSettingsPanel />,
    integrations: <AgentIntegrationSettings />,
    data: <DataSettingsPanel />,
    about: <AboutContent />,
  };

  const { narrow, listRef } = useNarrowSettings(resolvedTab);
  return (
    <div className="flex min-h-0 w-full flex-1 flex-col">
      <AppToastRegion queue={toastQueue} />
      <Tabs
        orientation={narrow ? 'horizontal' : 'vertical'}
        className="min-h-0 w-full flex-1 gap-0"
        selectedKey={resolvedTab}
        onSelectionChange={(key) => setTab(String(key) as SettingsTabId)}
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
              <Icon className="hidden size-4 shrink-0 text-muted group-aria-selected:text-accent sm:block" aria-hidden="true" />
              <span className="min-w-0 max-sm:whitespace-nowrap sm:wrap-break-word">{t(labelKey)}</span>
            </Tabs.Tab>
          ))}
        </Tabs.List>
        {items.map(({ id, labelKey }) => (
          <Tabs.Panel
            className="ms-0 min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-3 pt-4 pb-8 text-start sm:px-6 sm:pt-5"
            id={id}
            key={id}
          >
            {resolvedTab === id && (
              <div className="panel-arrival">
                {id !== 'integrations' && (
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

function SubscriptionSettingsPanel() {
  const { t } = useTranslation();
  const { state, error, save } = useQuotaState();
  if (!state && error) return <p role="status" className="text-sm text-danger">{t(error)}</p>;
  if (!state) return <div role="status" aria-label={t('settings.accountAlerts.loading')} className="space-y-3"><Skeleton className="h-5 w-40 rounded-md" /><Skeleton className="h-24 w-full rounded-xl" /></div>;
  return <div className="space-y-3">
    {error === 'usage.quota.loadFailed' && <p role="status" className="text-sm text-warning">{t(error)}</p>}
    <AccountAlertsSettings providers={state.providers} preferences={state.preferences} onSave={save} />
  </div>;
}

function GeneralSettingsPanel() {
  const { t, i18n } = useTranslation();
  const { theme, themeMode, setThemeMode } = useTheme();
  const { preference, systemLocale, locale, setPreference } = useLocalePreference();
  const [tokenUnitMode, setTokenUnitMode] = useTokenUnitMode();
  const hideTokenUnit = (i18n.resolvedLanguage ?? locale).toLowerCase().startsWith('en');

  return (
    <div className="flex flex-col gap-4">
      <Surface className="rounded-xl p-4" variant="secondary">
        <LanguagePreferenceControl value={preference} systemLocale={systemLocale} onChange={setPreference} />
      </Surface>
      <Surface className="rounded-xl p-4" variant="secondary">
        <ThemePreferenceControl value={themeMode} theme={theme} onChange={setThemeMode} />
      </Surface>
      {!hideTokenUnit && (
        <Surface className="rounded-xl p-4" variant="secondary">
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
            <HelpPopover title={t('settings.tokenUnit.label')}>
              <p>{t('settings.tokenUnit.description')}</p>
            </HelpPopover>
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
      </Surface>
      )}
    </div>
  );
}

function DataSettingsPanel() {
  const { t } = useTranslation();
  const { locale } = useLocalePreference();
  const [config, setConfig] = useState<TudConfigView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchConfig()
      .then((data) => {
        if (!cancelled) {
          setConfig(data);
          setError(null);
        }
      })
      .catch((reason) => {
        if (!cancelled) {
          console.error('[quotern-dashboard] failed to load config:', reason);
          setError('settings.loadConfigFailed');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="flex flex-col gap-4">
      {loading ? <div role="status" aria-label={t('settings.loadingConfig')} className="space-y-2"><Skeleton className="h-5 w-36 rounded-md" /><Skeleton className="h-24 w-full rounded-xl" /></div> : null}
      <LocalBackupPanel />
      <UsageRecoveryPanel />
      {error ? <StatusBanner tone="error" title={t(error)} /> : null}
      {!loading && !error && !config ? (
        <p className="text-sm text-muted">
          {t('settings.webDeviceHint')}
        </p>
      ) : null}
      {config ? (
        <Surface className="rounded-xl p-4" variant="secondary">
          <h3 className="mb-3 text-sm font-medium text-foreground">{t('settings.device.title')}</h3>
          <div className="flex flex-col gap-2 text-sm">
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
          </div>
        </Surface>
      ) : null}
    </div>
  );
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-1 text-sm sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <span className="text-muted">{label}</span>
      <span className="break-all font-mono text-xs sm:text-right">{value}</span>
    </div>
  );
}
