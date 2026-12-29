import { useMemo } from 'react';
import { FilterChromeActions } from '@/components/FilterChromeActions';
import type { DashboardToolUsageRow } from '../lib/dashboard-model';
import type { DashboardDateRange } from 'quotern-core/dashboard-range';
import type { DashboardRange } from '../lib/dashboard-range';
import { usePageFilters } from '../hooks/usePageFilters';
import { PageFilterBar } from './PageFilterBar';

export { ToolChannelSelect } from './ToolChannelSelect';
export { DASHBOARD_RANGE_DAYS, type DashboardRange } from '../lib/dashboard-range';

export function DashboardFilter({ value, customRange, onChange, onCustomRangeChange, tools, selectedTools, onToolsChange }: {
  value: DashboardRange;
  customRange: DashboardDateRange | null;
  onChange: (value: DashboardRange) => void;
  onCustomRangeChange: (range: DashboardDateRange) => void;
  tools: DashboardToolUsageRow[];
  selectedTools: string[];
  onToolsChange: (sources: string[]) => void;
}) {
  const filters = usePageFilters({ time: { value, customRange }, sources: selectedTools }, ({ time, sources }) => {
    if (time?.customRange) onCustomRangeChange(time.customRange);
    else if (time) onChange(time.value);
    if (sources) onToolsChange(sources);
  });
  const agents = useMemo(() => tools.filter(tool => tool.tokens > 0).map(({ source }) => ({ source })), [tools]);
  return <div className="mb-5">
    <PageFilterBar filters={filters} agents={agents}>
      <div className="ms-auto min-w-0 max-w-full"><FilterChromeActions /></div>
    </PageFilterBar>
  </div>;
}
