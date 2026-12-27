import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react';
import { useRouter } from '@tanstack/react-router';
import { onScrollIntent } from '../lib/scroll-intent.ts';
import type { SessionPageSearch } from '../lib/session-page';
import type { TaskSearch } from '../lib/task-page';
import type { PerformanceSearch } from '../lib/performance-page';
import type { PricingSearch } from '../lib/pricing-selection';

interface Searches {
  '/sessions': SessionPageSearch;
  '/tasks': TaskSearch;
  '/performance': PerformanceSearch;
  '/pricing': PricingSearch;
  '/subscriptions': undefined;
  '/achievements': undefined;
}
type Section = keyof Searches;
interface Position { top: number; inner?: number }
type Visit<K extends Section> = { search: Searches[K]; position: Position };

// One bounded set of visits per shell. History, deep links and explicit drilldowns
// keep their own route parameters instead of reading the last top-level filters.
export interface SectionHistory {
  visits: { [K in Section]?: Visit<K> };
  filters: Map<string, unknown>;
  resume?: Section;
}
export const SectionContext = createContext<SectionHistory | null>(null);

const page = () => document.querySelector<HTMLElement>('[data-dashboard-scroll-container]');
const list = () => document.querySelector<HTMLElement>('[data-performance-samples], [data-pricing-scroll]');

export function scrollSection({ top, inner }: Position) {
  (page() ?? window).scrollTo({ top, behavior: 'instant' });
  if (inner !== undefined) list()?.scrollTo({ top: inner, behavior: 'instant' });
}

// Only committed, non-URL filters belong here. Editors and dialogs stay local.
export function useSectionFilter<T>(key: string, initial: T) {
  const history = useContext(SectionContext);
  const [value, setValue] = useState<T>(() => history?.filters.has(key) ? history.filters.get(key) as T : initial);
  useLayoutEffect(() => { history?.filters.set(key, value); }, [history, key, value]);
  return [value, setValue] as const;
}

export function useSectionVisit<K extends Section>(section: K, search: Searches[K], ready: boolean) {
  const history = useContext(SectionContext);
  const router = useRouter();
  const [initial] = useState(() => {
    const visit = history?.visits[section];
    // A session may return to an earlier query than the last top-bar visit.
    return history?.resume === section && visit && JSON.stringify(visit.search) === JSON.stringify(search)
      ? visit.position : undefined;
  });
  const pending = useRef(initial);

  useLayoutEffect(() => {
    if (!history) return;
    history.resume = undefined;
    // onBeforeNavigate can be skipped after the root redirect to /dashboard.
    return router.subscribe('onBeforeLoad', ({ pathChanged, toLocation }) => {
      if (!pathChanged) return;
      if (section === '/sessions') {
        const session = search as SessionPageSearch;
        if (session.taskReturn && toLocation.pathname === '/tasks') history.resume = '/tasks';
        if (session.performanceReturn && toLocation.pathname === '/performance') history.resume = '/performance';
        if (session.subscriptionReturn && toLocation.pathname === '/subscriptions') history.resume = '/subscriptions';
        if (session.group || session.sessionId || session.taskReturn || session.performanceReturn || session.subscriptionReturn) return;
      }
      // A loading skeleton has no useful list position if the user switches again.
      const last = history.visits[section];
      if (!ready && last && JSON.stringify(last.search) === JSON.stringify(search)) return;
      const position = { top: page()?.scrollTop ?? window.scrollY, inner: list()?.scrollTop };
      history.visits[section] = { search, position } as SectionHistory['visits'][K];
    });
  }, [history, router, section, search, ready]);

  useLayoutEffect(() => {
    if (!pending.current || (!pending.current.top && !pending.current.inner)) return;
    const cancel = () => {
      pending.current = undefined;
      stopListening();
    };
    const stopListening = onScrollIntent(cancel);
    const frame = ready ? requestAnimationFrame(() => {
      if (pending.current) scrollSection(pending.current);
      cancel();
    }) : undefined;
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      stopListening();
    };
  }, [ready]);
}
