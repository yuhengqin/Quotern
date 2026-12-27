import { publishTokenUnit } from '../tauri-bridge';
import { useTokenUnitMode } from '../../../../../packages/dashboard/src/hooks/useTokenUnitMode';
import { DashboardNavigation } from '../../../../../packages/dashboard/src/components/DashboardNavigation';
import { usePageTitle } from '../../../../../packages/dashboard/src/hooks/usePageTitle';
import { useEffect, useState } from 'react';
import { Outlet, useLocation, useNavigate, useRouter } from '@tanstack/react-router';
import { useQuotaNavigation } from '../hooks/useQuotaNavigation';
import { ToastQueue } from '@heroui/react';
import { useTranslation } from 'quotern-i18n/react';
// Sidebar / FAB chrome temporarily hidden — actions moved to FilterChromeActions.
// import {
//   AppSidebar,
//   readSidebarCollapsed,
//   writeSidebarCollapsed,
// } from './AppSidebar';
import { AboutModal } from './AboutModal';
import { AppToastProvider as AppToastQueueProvider } from '../../../../../packages/dashboard/src/components/AppToastContext';
import { AutoUpdateNotice } from './AutoUpdateNotice';
import {
  AppToastProvider,
  type AppToastContent,
} from './AppToastProvider';
import { BackendConfigModal } from './BackendConfigModal';
// import { MobileActionBubble } from './MobileActionBubble';
import { ShareActivityModal } from './ShareActivityModal';
import { WindowTitleControls } from './WindowTitleControls';
import {
  dispatchOpenSettings,
  getDefaultSettingsTab,
  type SettingsTabId,
} from '@/lib/shell-events';
import { ShareSnapshotProvider } from '../../../../../packages/dashboard/src/hooks/ShareSnapshotContext';
import { AchievementProvider } from '../../../../../packages/dashboard/src/achievements/AchievementProvider';
import { AchievementOverlays } from '../../../../../packages/dashboard/src/achievements/AchievementOverlays';
import { updateAchievements } from '@/lib/api';
import { parseSessionPageSearch } from '../../../../../packages/dashboard/src/lib/session-page';

/** Root shell: filter chrome actions + nested route outlet. */
export function AppShell() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { history } = useRouter();
  const quotaNavigation = useQuotaNavigation();
  const pathname = useLocation({ select: (location) => location.pathname });
  // const [sidebarCollapsed, setSidebarCollapsed] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  usePageTitle(pathname, settingsOpen);
  const [tokenUnit] = useTokenUnitMode();
  useEffect(() => { publishTokenUnit(tokenUnit); }, [tokenUnit]);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>(getDefaultSettingsTab);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [hasScrolled, setHasScrolled] = useState(false);
  const [toastQueue] = useState(
    () => new ToastQueue<AppToastContent>({ maxVisibleToasts: 2 }),
  );
  useEffect(() => {
    if (!quotaNavigation) return;
    setSettingsOpen(false); setAboutOpen(false);
    void navigate({ to: '/dashboard', resetScroll: false });
  }, [quotaNavigation?.requestId, navigate]);

  useEffect(() => {
    const onBack = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.ctrlKey || event.shiftKey) return;
      const back = window.tud.platform === 'darwin'
        ? event.metaKey && !event.altKey && event.key === '['
        : event.altKey && !event.metaKey && event.key === 'ArrowLeft';
      if (!back || !history.canGoBack()) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [aria-expanded="true"][aria-haspopup]')) return;
      if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable="true"]')) return;
      event.preventDefault();
      history.back();
    };
    window.addEventListener('keydown', onBack);
    return () => window.removeEventListener('keydown', onBack);
  }, [history]);

  // useEffect(() => {
  //   setSidebarCollapsed(readSidebarCollapsed());
  // }, []);

  useEffect(() => {
    if (pathname !== '/settings') return;
    setSettingsOpen(true);
    void navigate({ to: '/dashboard', replace: true });
  }, [pathname, navigate]);

  useEffect(() => {
    const updateScrolledState = () => setHasScrolled(window.scrollY > 4);
    updateScrolledState();
    window.addEventListener('scroll', updateScrolledState, { passive: true });
    return () => window.removeEventListener('scroll', updateScrolledState);
  }, []);

  useEffect(() => {
    if (typeof window.tud?.onOpenSettings !== 'function') return;
    return window.tud.onOpenSettings((detail) => {
      if (detail?.tab) setSettingsTab(detail.tab);
      dispatchOpenSettings(detail);
      setSettingsOpen(true);
    });
  }, []);

  useEffect(() => {
    const api = window.tud?.notifications ?? window.tud?.dshPet;
    if (typeof api?.getNavigation !== 'function') return;
    let disposed = false, running = false, again = false;
    const consume = () => {
      again = true;
      if (running) return;
      running = true;
      void (async () => {
        while (again && !disposed) {
          again = false;
          const target = await api.getNavigation();
          if (!target || disposed) continue;
          setSettingsOpen(false); setAboutOpen(false);
          await navigate({ to: '/sessions', search: parseSessionPageSearch({ sessionSource: target.source, sessionId: target.sessionId, sessionFocus: target.navigationId }), resetScroll: false });
          if (!disposed) await api.acknowledgeNavigation(target.navigationId);
        }
      })().catch(() => {}).finally(() => { running = false; });
    };
    const unsubscribe = api.onNavigation(consume);
    consume();
    return () => { disposed = true; unsubscribe(); };
  }, [navigate]);

  useEffect(() => {
    if (typeof window.tud?.onRuntimeNotice !== 'function') return;
    return window.tud.onRuntimeNotice((detail) => {
      if (detail.kind !== 'config-reset') return;
      toastQueue.add({
        title: t('desktop.shell.configReset'),
        variant: 'warning',
      });
    });
  }, [toastQueue, t]);

  // const toggleSidebarCollapsed = () => {
  //   setSidebarCollapsed((prev) => {
  //     const next = !prev;
  //     writeSidebarCollapsed(next);
  //     return next;
  //   });
  // };

  return (
    <AppToastQueueProvider queue={toastQueue}>
      <ShareSnapshotProvider>
        <AchievementProvider request={updateAchievements}>
        <div
          className="flex min-h-svh flex-col bg-background text-foreground"
        >
        <AppToastProvider queue={toastQueue} />
        <AutoUpdateNotice toastQueue={toastQueue} />
      {/* Fixed title chrome: transparent until scrolled, then frosted; always draggable. */}
      <div
        data-tauri-drag-region
        className={`desktop-window-drag-region fixed inset-x-0 top-0 z-50 flex items-stretch transition-colors duration-[var(--motion-feedback)] ease-[var(--motion-settle)] motion-reduce:transition-none ${
          hasScrolled
            ? 'bg-background/90 backdrop-blur-md'
            : 'bg-transparent'
        }`}
      >
        <div data-tauri-drag-region className="min-w-0 flex-1" />
        <WindowTitleControls />
      </div>
      {/* Reserve layout space matching the fixed title strip. */}
      <div className="shrink-0" style={{ height: 'var(--desktop-titlebar-height)' }} aria-hidden="true" />
      <div className="relative flex-1">
        {/* <aside
          className="fixed top-1/2 z-30 hidden -translate-x-full -translate-y-1/2 min-[1488px]:block"
          style={{
            left: `max(0.75rem, calc(50% - ${CONTENT_HALF_PX}px - ${SIDEBAR_CONTENT_GAP}))`,
          }}
        >
          <AppSidebar
            collapsed={sidebarCollapsed}
            onToggleCollapsed={toggleSidebarCollapsed}
          />
        </aside> */}

        <DashboardNavigation>
          <div className="relative mx-auto w-full max-w-300 px-4 py-5 pb-12 sm:py-6 md:px-8 min-[1040px]:pb-10 2xl:max-w-360">
            <main className="route-content min-w-0 w-full">
              <Outlet />
            </main>
          </div>
        </DashboardNavigation>
        {/* <MobileActionBubble /> */}

        <BackendConfigModal
          hideTrigger
          isOpen={settingsOpen}
          onOpenChange={setSettingsOpen}
          activeTab={settingsTab}
          onTabChange={setSettingsTab}
        />
        <AboutModal hideTrigger isOpen={aboutOpen} onOpenChange={setAboutOpen} />
        <ShareActivityModal />
      </div>
        </div>
        <AchievementOverlays />
        </AchievementProvider>
      </ShareSnapshotProvider>
    </AppToastQueueProvider>
  );
}
