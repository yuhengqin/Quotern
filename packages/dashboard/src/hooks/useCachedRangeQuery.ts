import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { RangeQueryCache } from 'quotern-core/range-query-cache';
import { DATA_SYNCED_EVENT } from '@/lib/shell-events';
import { subscribeAutomaticRefresh } from '../lib/dashboard-refresh';
import { isDemoMode } from '#demo-runtime';

/** Cache display scopes separately from exact request identities (e.g. rolling 1D). */
export function useCachedRangeQuery<T>(cacheKey: string, requestKey: string, load: () => Promise<T>, enabled: boolean, options?: {
  snapshot?: object;
  loadOnEntry?: boolean;
}) {
  const { snapshot, loadOnEntry } = options ?? {};
  const [cache] = useState(() => new RangeQueryCache<T>());
  const token = useMemo(() => ({ requestKey, snapshot }), [requestKey, snapshot]);
  const getSnapshot = useCallback(() => cache.getSnapshot(cacheKey), [cache, cacheKey]);
  const state = useSyncExternalStore(cache.subscribe, getSnapshot, getSnapshot);
  const retry = useCallback(() => {
    if (enabled) void cache.refresh(cacheKey, token, load, true);
  }, [cache, cacheKey, token, load, enabled]);

  useEffect(() => {
    if (!enabled) return;
    const refresh = () => {
      if (!document.hidden) void cache.refresh(cacheKey, token, load);
    };
    const revalidate = () => {
      if (!document.hidden) void cache.refresh(cacheKey, token, load, true);
    };
    // A route can commit while the WebView is becoming hidden. Its first read
    // must not depend on a later focus event, even though background refresh stays paused.
    if (loadOnEntry || isDemoMode()) void cache.refresh(cacheKey, token, load);
    else refresh();
    const stopAutomatic = subscribeAutomaticRefresh(refresh, { readOnly: isDemoMode(), onFocus: revalidate });
    window.addEventListener(DATA_SYNCED_EVENT, revalidate);
    return () => {
      stopAutomatic();
      window.removeEventListener(DATA_SYNCED_EVENT, revalidate);
    };
  }, [cache, cacheKey, token, load, enabled, loadOnEntry]);

  return { ...state, retry };
}
