import { useState, type ReactNode } from 'react';
import { RefreshCw, Settings, Share2 } from 'lucide-react';
import { Button } from '@heroui/react';
import { Tooltip } from '@/components/Tooltip';
import { useTranslation } from 'quotern-i18n/react';
import { DashboardNavigation } from '../../../../../packages/dashboard/src/components/DashboardNavigation';
import { AutoUpdateAction } from '@/components/AutoUpdateAction';
import { useAppToastQueue } from '../../../../../packages/dashboard/src/components/AppToastContext';
import { CHROME_ICON_BUTTON_CLASS_NAME } from '../../../../../packages/dashboard/src/components/chrome-action-styles';
import { isCliBackend, triggerSync } from '@/lib/api';
import {
  dispatchDataSynced,
  dispatchOpenSettings,
  shareCurrentPage,
} from '@/lib/shell-events';
import { cn } from '../../../../../packages/dashboard/src/lib/utils';
import type { SessionScope } from '../../../../../packages/dashboard/src/lib/session-page';

const primaryChromeBtn =
  'inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-[#1e80ff] px-2.5 text-[12px] font-medium text-white outline-none transition-colors hover:bg-[#1171ee] focus-visible:ring-2 focus-visible:ring-[#1e80ff]/40 disabled:pointer-events-none disabled:opacity-40 dark:bg-[#4b9cff] dark:hover:bg-[#3a8ff0]';
/** Filter-bar chrome: page actions / refresh / settings. */
export function FilterChromeActions({ sessionScope }: { sessionScope?: SessionScope }) {
  const { t } = useTranslation();
  const cliBackend = isCliBackend();
  const toastQueue = useAppToastQueue();
  const [busy, setBusy] = useState(false);
  const refreshLabel = t(cliBackend ? 'shell.syncData' : 'shell.refreshData');

  const refreshData = async () => {
    setBusy(true);
    try {
      if (cliBackend) {
        const result = await triggerSync();
        if (!result.ok) {
          toastQueue.add({
            title: t(result.status === 'partial' ? 'shell.syncPartial' : 'shell.syncFailed'),
            variant: 'danger',
          });
          if (result.status === 'partial') {
            dispatchDataSynced();
          }
          return;
        }
        toastQueue.add({
          title: t(result.status === 'skipped' ? 'shell.syncSkipped' : 'shell.syncSuccess'),
          variant: 'success',
        });
        // Electron IPC already pushes DATA_SYNCED; a second dispatch double-reloads charts.
        if (typeof window.tud?.onDataSynced !== 'function') {
          dispatchDataSynced();
        }
      } else {
        dispatchDataSynced();
      }
    } catch {
      toastQueue.add({
        title: t('shell.syncFailed'),
        variant: 'danger',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <AutoUpdateAction className={primaryChromeBtn} />
      <DashboardNavigation local={cliBackend} scope={sessionScope} />
      <div className="ms-auto flex items-center gap-1 border-s border-separator ps-2">
        <ChromeAction
          icon={<Share2 className="size-4" aria-hidden />}
          label={t('shell.share')}
          onPress={() => {
            void shareCurrentPage();
          }}
        />
        <ChromeAction
          disabled={busy}
          icon={
            <RefreshCw
              className={cn('size-4', busy && 'motion-safe:animate-spin')}
              aria-hidden
            />
          }
          label={refreshLabel}
          onPress={() => {
            void refreshData();
          }}
        />
        <ChromeAction
          icon={<Settings className="size-4" aria-hidden />}
          label={t('shell.settings')}
          onPress={() => dispatchOpenSettings()}
        />
      </div>
    </div>
  );
}

function ChromeAction({
  icon,
  label,
  onPress,
  disabled,
}: {
  icon: ReactNode;
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Tooltip closeDelay={80} delay={100}>
      <Button
        aria-label={label}
        className={CHROME_ICON_BUTTON_CLASS_NAME}
        isDisabled={disabled}
        isIconOnly
        onPress={onPress}
        size="sm"
        variant="tertiary"
      >
        {icon}
      </Button>
      <Tooltip.Content placement="bottom">
        <p>{label}</p>
      </Tooltip.Content>
    </Tooltip>
  );
}
