import { createContext, useContext, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Link, useMatches } from '@tanstack/react-router';
import { Button, Popover } from '@heroui/react';
import { ChevronDown, Settings } from 'lucide-react';
import { useTranslation } from 'quotern-i18n/react';
import { AchievementEntry } from '../achievements/AchievementEntry';
import { pageTitles } from '../hooks/usePageTitle';
import { scrollSection, SectionContext, type SectionHistory } from '../hooks/useSectionHistory';
import { isCliBackend } from '@/lib/api';
import { dispatchOpenSettings } from '@/lib/shell-events';
import { isDemoMode } from '@/lib/demo-runtime';
import { rememberDashboardScroll } from '../lib/dashboard-return-state';
import { createTaskSearch } from '../lib/task-page';
import { createPerformanceSearch } from '../lib/performance-page';
import { createSessionPageSearch, type SessionScope } from '../lib/session-page';
import { Tooltip } from './Tooltip';
import './dashboard-navigation.css';

const ScopeContext = createContext<(scope: SessionScope) => void>(() => {});

export function useDashboardNavigationScope(
  days: number, selectedDate: string | null, dateRange: SessionScope['dateRange'], sources: string[], preset: SessionScope['preset'],
) {
  const publish = useContext(ScopeContext);
  useLayoutEffect(() => {
    publish({ days, selectedDate, dateRange, sources, preset });
  }, [publish, days, selectedDate, dateRange, sources, preset]);
}

// Measure inert labels, never duplicate interactive links. The available row
// already excludes the settings button and the shell's horizontal insets.
function useVisibleLinks(selected: number, count: number) {
  const row = useRef<HTMLDivElement>(null);
  const labels = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(() => Array.from({ length: count }, (_, i) => i));
  useLayoutEffect(() => {
    const container = row.current!;
    const gauge = labels.current!;
    const measure = () => {
      const widths = Array.from(gauge.children, el => el.getBoundingClientRect().width);
      const more = widths.pop()!;
      const available = container.clientWidth;
      const shown = widths.map((_, i) => i);
      let needed = widths.reduce((sum, width) => sum + width, 0);
      if (needed > available) {
        needed += more;
        for (let i = shown.length - 1; i >= 0 && needed > available; i--) {
          if (i === selected) continue;
          needed -= widths[i];
          shown.splice(i, 1);
        }
      }
      setVisible(previous => previous.join() === shown.join() ? previous : shown);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    for (const label of gauge.children) observer.observe(label);
    measure();
    return () => observer.disconnect();
  }, [selected, count]);
  return { row, labels, visible };
}

export function DashboardNavigation({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const current = useMatches({ select: matches => matches.at(-1)?.routeId });
  const [open, setOpen] = useState(false);
  const [history] = useState<SectionHistory>(() => ({ visits: {}, filters: new Map() }));
  const [scope, setScope] = useState<SessionScope>({ days: 7, selectedDate: null, dateRange: null, sources: [] });
  const local = isCliBackend();
  const desktop = 'tud' in window;
  const analysis = local && !isDemoMode()
    && (['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname) || desktop);
  const { visits } = history;
  const links = [
    { to: '/dashboard' },
    ...(local ? [{ to: '/sessions', search: visits['/sessions']?.search ?? createSessionPageSearch(scope) }] as const : []),
    ...(analysis ? [
      { to: '/tasks', search: visits['/tasks']?.search ?? createTaskSearch(scope) },
      { to: '/subscriptions' },
    ] as const : []),
    ...(local ? [{ to: '/performance', search: visits['/performance']?.search ?? createPerformanceSearch(scope) }] as const : []),
    { to: '/pricing', search: visits['/pricing']?.search ?? { q: '' } },
    { to: '/achievements' },
  ] as const;
  type Destination = typeof links[number]['to'];
  const { row, labels, visible } = useVisibleLinks(links.findIndex(link => link.to === current), links.length);
  const hidden = links.filter((_, i) => !visible.includes(i));
  useLayoutEffect(() => { setOpen(false); }, [current, visible]);

  const navigate = (event: MouseEvent, to: Destination) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    setOpen(false);
    if (current === to) {
      event.preventDefault();
      scrollSection({ top: 0, inner: 0 });
      return;
    }
    if (current === '/dashboard') rememberDashboardScroll(scope.selectedDate, [...scope.sources]);
    history.resume = to === '/dashboard' ? undefined : to;
  };

  const renderLink = (link: typeof links[number]) => {
    const { to } = link;
    const onClick = (event: MouseEvent) => navigate(event, to);
    if (to === '/achievements') return <AchievementEntry key={to} onClick={onClick} />;
    return <Link key={to} to={to} search={'search' in link ? link.search : undefined}
      activeOptions={{ exact: true, includeSearch: false }}
      className="section-link" data-secondary={to === '/pricing' || undefined} onClick={onClick}>{t(pageTitles[to])}</Link>;
  };
  const more = <>{t('shell.morePages')}<ChevronDown className="size-3.5" aria-hidden /></>;

  return <SectionContext.Provider value={history}><ScopeContext.Provider value={setScope}>
    {desktop && <div className="h-12" aria-hidden />}
    <nav aria-label={t('shell.navigation')} data-dashboard-navigation
      className={`z-40 h-12 shrink-0 border-b border-separator bg-background ${desktop ? 'fixed inset-x-0 top-[var(--desktop-titlebar-height,0px)]' : 'relative'}`}>
      <div className="mx-auto flex h-full w-full max-w-300 items-center gap-2 px-4 md:px-8 2xl:max-w-360">
        <div className="section-bar" ref={row}>
          <div className="section-measure" aria-hidden ref={labels}>
            {links.map(link => <span key={link.to} className="section-link">{t(pageTitles[link.to])}</span>)}
            <span className="section-link section-more">{more}</span>
          </div>
          {links.map((link, index) => visible.includes(index) && renderLink(link))}
          {hidden.length > 0 && <Popover isOpen={open} onOpenChange={setOpen}>
            <Popover.Trigger className="section-link section-more">{more}</Popover.Trigger>
            <Popover.Content placement="bottom end" className="w-44 max-w-[calc(100vw-2rem)] overflow-y-auto">
              <Popover.Dialog aria-label={t('shell.navigation')} className="section-menu flex flex-col p-1.5">
                {hidden.map(renderLink)}
              </Popover.Dialog>
            </Popover.Content>
          </Popover>}
        </div>
        <Tooltip>
          <Button aria-label={t('shell.settings')} isIconOnly variant="ghost" size="sm"
            className="size-8 shrink-0 rounded-full text-foreground/75" onPress={() => dispatchOpenSettings()}>
            <Settings className="size-[17px]" aria-hidden />
          </Button>
          <Tooltip.Content>{t('shell.settings')}</Tooltip.Content>
        </Tooltip>
      </div>
    </nav>
    {children}
  </ScopeContext.Provider></SectionContext.Provider>;
}
