import { useEffect, useMemo, useReducer } from 'react';
import { isDemoMode } from '#demo-runtime';
import { rollingDayRange } from '@/lib/dashboard-date-range';
import { DATA_SYNCED_EVENT } from '@/lib/shell-events';
import { ROLLING_DAY_TICK_MS } from '../lib/dashboard-refresh';

/** All cards and requests share one clock boundary; resume advances it too. */
export function useRollingDayRange(active: boolean) {
  // Read once on activation, before the first request. Don't reuse a previous visit's bounds.
  const [tick, advance] = useReducer(value => value + 1, 0);
  const range = useMemo(() => active ? rollingDayRange() : null, [active, tick]);
  useEffect(() => {
    if (!active || isDemoMode()) return;
    const refresh = () => { if (!document.hidden) advance(); };
    const timer = window.setInterval(refresh, ROLLING_DAY_TICK_MS);
    window.addEventListener('focus', refresh);
    window.addEventListener(DATA_SYNCED_EVENT, refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener(DATA_SYNCED_EVENT, refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [active]);
  return range;
}
