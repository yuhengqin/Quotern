import type { DashboardToolUsageRow } from '../../../../../packages/dashboard/src/lib/dashboard-model.ts';
import { useMemo } from 'react';
import { useTranslation } from 'quotern-i18n/react';
import { FilterChromeActions } from '@/components/FilterChromeActions';
import type { SessionScope } from '../../../../../packages/dashboard/src/lib/session-page';
import { ToolChannelSelect } from '../../../../../packages/dashboard/src/components/DashboardFilter';
import { DashboardTimeRangeControl } from '../../../../../packages/dashboard/src/components/DashboardTimeRangeControl';
import type { DashboardDateRange } from 'quotern-core/dashboard-range';
import type { DashboardRange } from '../../shared/dashboard-range';

export { ToolChannelSelect } from '../../../../../packages/dashboard/src/components/DashboardFilter';
export {
  DASHBOARD_RANGE_DAYS,
  type DashboardRange,
} from '../../shared/dashboard-range';

export function DashboardFilter({
  value,
  onChange,
  tools,
  selectedTools,
  onToolsChange,
  customRange = null,
  onCustomRangeChange,
  disabled = false,
  sessionScope,
}: {
  value: DashboardRange;
  onChange: (value: DashboardRange) => void;
  tools: DashboardToolUsageRow[];
  /** Empty = all available tools. */
  selectedTools: string[];
  onToolsChange: (sources: string[]) => void;
  customRange?: DashboardDateRange | null;
  onCustomRangeChange: (range: DashboardDateRange) => void;
  /** When true, ignore range/tool changes (e.g. while local range sync runs). */
  disabled?: boolean;
  sessionScope?: SessionScope;
}) {
  const { t } = useTranslation();
  const availableTools = useMemo(
    () => tools.filter((tool) => tool.tokens > 0),
    [tools],
  );

  return (
    <div className="mb-5 flex min-w-0 select-none flex-wrap items-center gap-2" aria-label={t('usage.filter.conditions')}>
      <DashboardTimeRangeControl value={value} customRange={customRange} onChange={onChange} onCustomRangeChange={onCustomRangeChange} disabled={disabled} />

      {/* Reserve the Agent slot so time controls stay stable as data changes. */}
      <div className="flex min-h-8 min-w-0 shrink-0 items-center">
        {availableTools.length > 0 || selectedTools.length > 0 ? (
          <ToolChannelSelect
            selectedTools={selectedTools}
            tools={availableTools}
            onChange={(sources) => {
              if (disabled) return;
              onToolsChange(sources);
            }}
          />
        ) : null}
      </div>

      <div className="ml-auto min-w-0 max-w-full max-sm:w-full">
        <FilterChromeActions sessionScope={sessionScope} />
      </div>
    </div>
  );
}
