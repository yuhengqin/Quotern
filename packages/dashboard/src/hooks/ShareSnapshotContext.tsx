import type { DashboardData, DashboardUsageSummary } from '../lib/dashboard-model.ts';
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { SharePosterDetails } from '../components/SharePosterArtwork';
import type { ShareFilters } from '../lib/share-snapshot';

export interface ShareSnapshot {
  data: DashboardData;
  filters: ShareFilters;
  loading: boolean;
  error: string | null;
  details?: SharePosterDetails;
  rangeLabel: string;
  summary: DashboardUsageSummary;
}

interface ShareSnapshotContextValue {
  publishSnapshot: (snapshot: ShareSnapshot) => void;
  snapshot: ShareSnapshot | null;
}

const ShareSnapshotContext = createContext<ShareSnapshotContextValue | null>(null);

export function ShareSnapshotProvider({ children }: { children: ReactNode }) {
  const [snapshot, setSnapshot] = useState<ShareSnapshot | null>(null);
  const publishSnapshot = useCallback((next: ShareSnapshot) => {
    setSnapshot(next);
  }, []);
  const value = useMemo(
    () => ({ publishSnapshot, snapshot }),
    [publishSnapshot, snapshot],
  );

  return (
    <ShareSnapshotContext.Provider value={value}>
      {children}
    </ShareSnapshotContext.Provider>
  );
}

export function useShareSnapshot(): ShareSnapshotContextValue {
  const value = useContext(ShareSnapshotContext);
  if (!value) {
    throw new Error('useShareSnapshot must be used within ShareSnapshotProvider');
  }
  return value;
}
