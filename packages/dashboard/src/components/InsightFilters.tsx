import type { ReactNode } from 'react';
import { useTranslation } from 'quotern-i18n/react';
import { insightRangeControl, selectInsightRange, type InsightRange } from '../lib/insight-range';
import { DashboardTimeRangeControl } from './DashboardTimeRangeControl';
import { HelpPopover } from './HelpPopover';

export function InsightFilters({ title, help, search, onRangeChange, children }: {
  title: string;
  help: string;
  search: InsightRange;
  onRangeChange: (patch: Partial<InsightRange>) => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const control = insightRangeControl(search);
  return <header className="@container/insights min-w-0">
    <h1 className="sr-only">{title}</h1>
    <div role="group" aria-label={t('usage.filter.conditions')} className="flex min-w-0 flex-wrap items-center gap-2">
      <DashboardTimeRangeControl {...control} last24HoursHint={t('usage.range.last24Hours')}
        onChange={value => onRangeChange(selectInsightRange(value))}
        onCustomRangeChange={period => onRangeChange({ ...selectInsightRange(control.value), period })} />
      {children}
      <HelpPopover title={t('insights.basis')} showTitle><p>{help}</p></HelpPopover>
    </div>
  </header>;
}
