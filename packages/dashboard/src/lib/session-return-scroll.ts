import { useLayoutEffect, useRef } from 'react';
import type { PerformanceSearch } from './performance-page';
import type { TaskSearch } from './task-page';

type ReturnTarget = PerformanceSearch | TaskSearch | 'subscriptions';
let saved: { key: string; top: number; samples?: number } | undefined;
const container = () => document.querySelector<HTMLElement>('[data-dashboard-scroll-container]');
const samples = () => document.querySelector<HTMLElement>('[data-performance-samples]');

export function rememberSessionReturnScroll(target: ReturnTarget) {
  saved = {
    key: JSON.stringify(target),
    top: container()?.scrollTop ?? window.scrollY,
    samples: samples()?.scrollTop,
  };
}

export function useSessionReturnScroll(target: ReturnTarget, ready: boolean) {
  const pending = useRef(saved?.key === JSON.stringify(target) ? saved : undefined);
  useLayoutEffect(() => {
    const state = pending.current;
    if (!ready || !state) return;
    const frame = requestAnimationFrame(() => {
      (container() ?? window).scrollTo({ top: state.top, behavior: 'instant' });
      if (state.samples !== undefined) samples()?.scrollTo({ top: state.samples, behavior: 'instant' });
      pending.current = undefined;
      if (saved === state) saved = undefined;
    });
    return () => cancelAnimationFrame(frame);
  }, [ready]);
}
