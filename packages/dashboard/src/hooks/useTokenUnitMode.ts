import { useSyncExternalStore } from 'react';
import { i18n } from 'quotern-i18n';
import { getTokenUnitMode, setTokenUnitMode, type TokenUnitMode } from '../lib/utils';

function subscribe(onStoreChange: () => void): () => void {
  const handle = () => onStoreChange();
  i18n.on('displayPreferencesChanged', handle);
  window.addEventListener('storage', handle);
  return () => {
    i18n.off('displayPreferencesChanged', handle);
    window.removeEventListener('storage', handle);
  };
}

/** Reactive token unit preference synced with display preference events and cross-tab storage. */
export function useTokenUnitMode(): [TokenUnitMode, (mode: TokenUnitMode) => void] {
  const mode = useSyncExternalStore(subscribe, getTokenUnitMode, getTokenUnitMode);
  return [mode, setTokenUnitMode];
}
