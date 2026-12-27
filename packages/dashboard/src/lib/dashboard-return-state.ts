import { onScrollIntent } from './scroll-intent.ts';
import { useEffect, useLayoutEffect, useRef } from 'react';

type DashboardReturnState = {
  selectedDate: string | null;
  selectedTools: string[];
  scrollTop: number;
  sessionView?: 'sessions' | 'billing';
};

let returnState: DashboardReturnState | null = null;
let leavingDashboard = false;

export function getDashboardReturnState(): DashboardReturnState | null {
  return returnState;
}

export function saveDashboardFilters(selectedDate: string | null, selectedTools: string[]): void {
  returnState = {
    ...returnState,
    selectedDate,
    selectedTools: [...selectedTools],
    scrollTop: returnState?.scrollTop ?? 0,
  };
}

export function rememberDashboardSessionView(sessionView: 'sessions' | 'billing'): void {
  returnState = {
    selectedDate: null, selectedTools: [], scrollTop: 0,
    ...returnState,
    sessionView,
  };
}

function scrollContainer(): HTMLElement | Window {
  return document.querySelector<HTMLElement>('[data-dashboard-scroll-container]') ?? window;
}

function scrollTop(container: HTMLElement | Window): number {
  return container === window ? window.scrollY : (container as HTMLElement).scrollTop;
}

export function rememberDashboardScroll(selectedDate: string | null, selectedTools: string[]): void {
  saveDashboardFilters(selectedDate, selectedTools);
  if (returnState) returnState.scrollTop = scrollTop(scrollContainer());
  leavingDashboard = true;
}

export function useDashboardReturnState(
  selectedDate: string | null,
  selectedTools: string[],
  loading: boolean,
): void {
  const pendingScroll = useRef(returnState?.scrollTop ?? 0);
  const restoring = useRef(pendingScroll.current > 0);

  useEffect(() => {
    saveDashboardFilters(selectedDate, selectedTools);
  }, [selectedDate, selectedTools]);

  useEffect(() => {
    leavingDashboard = false;
    const container = scrollContainer();
    const onScroll = () => {
      if (returnState && !restoring.current && !leavingDashboard) returnState.scrollTop = scrollTop(container);
    };
    container.addEventListener('scroll', onScroll, { passive: true });
    return () => container.removeEventListener('scroll', onScroll);
  }, []);

  useLayoutEffect(() => {
    if (!restoring.current) return;
    const target = pendingScroll.current;
    const container = scrollContainer();
    let frame = 0;
    const restore = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        container.scrollTo({ top: target, behavior: 'instant' });
      });
    };
    const observer = new ResizeObserver(restore);
    const page = document.querySelector('.dashboard-page');
    const cleanup = () => {
      window.clearTimeout(timer);
      observer.disconnect();
      cancelAnimationFrame(frame);
      stopListening();
    };
    const finish = () => {
      cleanup();
      restoring.current = false;
      if (returnState) returnState.scrollTop = scrollTop(container);
    };
    const stopListening = onScrollIntent(finish);
    const timer = loading ? undefined : window.setTimeout(finish, 1500);
    if (!loading) {
      if (page) observer.observe(page);
      restore();
    }
    return cleanup;
  }, [loading]);
}
