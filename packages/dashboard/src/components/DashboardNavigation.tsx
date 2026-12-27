import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Link, useMatches } from '@tanstack/react-router';
import { Popover } from '@heroui/react';
import { Activity, ChevronDown, CircleDollarSign, Gauge, History, LayoutDashboard, ListChecks } from 'lucide-react';
import { useTranslation } from 'quotern-i18n/react';
import { AchievementEntry } from '../achievements/AchievementEntry';
import { pageTitles } from '../hooks/usePageTitle';
import { isCliBackend } from '@/lib/api';
import { isDemoMode } from '@/lib/demo-runtime';
import { rememberDashboardScroll } from '../lib/dashboard-return-state';
import { createTaskSearch } from '../lib/task-page';
import { createPerformanceSearch } from '../lib/performance-page';
import { createSessionPageSearch, type SessionScope } from '../lib/session-page';
import { CHROME_LINK_CLASS_NAME } from './chrome-action-styles';

const ScopeContext = createContext<(scope: SessionScope) => void>(() => {});
const compact = window.matchMedia('(max-width: 899px)');
const subscribe = (update: () => void) => {
  compact.addEventListener('change', update);
  return () => compact.removeEventListener('change', update);
};

// Keep the last overview scope available when switching directly between sections.
export function useDashboardNavigationScope(
  days: number, selectedDate: string | null, dateRange: SessionScope['dateRange'], sources: string[],
) {
  const publish = useContext(ScopeContext);
  useLayoutEffect(() => {
    publish({ days, selectedDate, dateRange, sources });
  }, [publish, days, selectedDate, dateRange, sources]);
}

export function DashboardNavigation({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const current = useMatches({ select: matches => matches.at(-1)?.routeId });
  const narrow = useSyncExternalStore(subscribe, () => compact.matches);
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<SessionScope>({ days: 7, selectedDate: null, dateRange: null, sources: [] });
  const local = isCliBackend();
  const desktop = 'tud' in window;
  const analysis = local && !isDemoMode()
    && (['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname) || desktop);

  useLayoutEffect(() => { setOpen(false); }, [current, narrow]);

  const links = [
    { to: '/dashboard', icon: LayoutDashboard },
    ...(local ? [{ to: '/sessions', icon: History, search: createSessionPageSearch(scope) }] : []),
    ...(analysis ? [
      { to: '/tasks', icon: ListChecks, search: createTaskSearch(scope) },
      { to: '/subscriptions', icon: Gauge },
    ] : []),
    ...(local ? [{ to: '/performance', icon: Activity, search: createPerformanceSearch(scope) }] : []),
    { to: '/pricing', icon: CircleDollarSign, search: { q: '' } },
  ] as const;
  const visible = narrow ? links.filter(link => link.to === '/dashboard' || link.to === current) : links;
  const onNavigate = () => {
    if (current === '/dashboard') rememberDashboardScroll(scope.selectedDate, [...scope.sources]);
    setOpen(false);
  };

  const renderLink = (link: typeof links[number]) => {
    const { to, icon: Icon } = link;
    return (
      <Link key={to} to={to} search={'search' in link ? link.search : undefined}
        activeOptions={{ exact: true, includeSearch: false }}
        className={CHROME_LINK_CLASS_NAME}
        onClick={event => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          if (current === to) event.preventDefault();
          else onNavigate();
        }}>
        <Icon className="hidden size-4 sm:block" aria-hidden />{t(pageTitles[to])}
      </Link>
    );
  };
  const achievement = <AchievementEntry active={current === '/achievements'} onNavigate={onNavigate} />;

  return <ScopeContext.Provider value={setScope}>
    {/* Keep the desktop trigger out of the scrolling document so focus cannot move the overview. */}
    {desktop && <div className="h-12" aria-hidden />}
    <nav aria-label={t('shell.navigation')} data-dashboard-navigation
      className={`z-40 h-12 shrink-0 border-b border-separator bg-background ${desktop ? 'fixed inset-x-0 top-[var(--desktop-titlebar-height,0px)]' : 'relative'}`}>
      <div className="mx-auto flex h-full w-full max-w-300 items-center gap-1 px-4 md:px-8 2xl:max-w-360">
        {visible.map(renderLink)}
        {(!narrow || current === '/achievements') && achievement}
        {narrow && <Popover isOpen={open} onOpenChange={setOpen}>
          <Popover.Trigger className="ms-auto inline-flex min-h-9 shrink-0 items-center gap-1 rounded-full bg-surface-secondary px-3 text-xs font-medium focus-visible:outline-2 focus-visible:outline-accent">
            {t('shell.morePages')}<ChevronDown className="size-4" aria-hidden />
          </Popover.Trigger>
          <Popover.Content placement="bottom end" className="w-52 max-w-[calc(100vw-2rem)] overflow-y-auto">
            <Popover.Dialog aria-label={t('shell.navigation')} className="flex flex-col gap-1 p-2 [&_a]:min-h-10 [&_a]:justify-start">
              {links.filter(link => !visible.includes(link)).map(renderLink)}
              {current !== '/achievements' && achievement}
            </Popover.Dialog>
          </Popover.Content>
        </Popover>}
      </div>
    </nav>
    {children}
  </ScopeContext.Provider>;
}
