import { useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Button } from '@heroui/react';
import { X } from 'lucide-react';
import { useTranslation } from 'quotern-i18n/react';
import type { DashboardDateRange } from 'quotern-core/dashboard-range';
import { useSessionList } from '@/hooks/useSessionList';
import type { PageFilterController } from '../hooks/usePageFilters';
import { sessionActivityFacets } from '../lib/session-activity';
import { parseSessionPageSearch, type SessionPageSearch } from '../lib/session-page';
import { sourceLabel } from '../lib/tokens';
import { DashboardTimeRangeControl } from './DashboardTimeRangeControl';
import { FilterSearch } from './FilterSearch';
import { ProjectFilter } from './ProjectFilter';
import { InsightSelect } from './InsightSelect';
import { ToolChannelSelect } from './ToolChannelSelect';

type AgentRange = {
  days: number;
  dateRange?: DashboardDateRange | null;
  sessionFilters?: Pick<SessionPageSearch, 'q' | 'project' | 'model'>;
};

// Task pages and scoped samples cannot enumerate the other agents. Read the
// complete session facets only while the picker is open, independent of paging.
function useAgentOptions(range: AgentRange | undefined, open: boolean) {
  const { days, dateRange, sessionFilters } = range ?? {};
  const { q, project, model } = sessionFilters ?? {};
  const search = useMemo(() => parseSessionPageSearch({ days, q, project, model }), [days, q, project, model]);
  const { currentData, loading, error, retry } = useSessionList(search, dateRange ?? null, Boolean(range && open));
  const data = useMemo(() => {
    if (!currentData) return;
    const facets = 'facets' in currentData ? currentData.facets
      : sessionActivityFacets(currentData.sessions, search.q, [], search.project, search.model);
    return facets.sources.map(({ value, count }) => ({ source: value, count: sessionFilters ? count : undefined }));
  }, [currentData, search, sessionFilters]);
  return { data, loading, error, retry };
}

export function PageFilterBar({ filters, agents, agentRange, projects, models, searchField, title, children, last24HoursHint, displayProject }: {
  filters: PageFilterController;
  agents: { source: string; count?: number }[];
  agentRange?: AgentRange;
  projects?: ComponentProps<typeof ProjectFilter>['options'];
  displayProject?: (value: string) => string;
  models?: { id: string; label: string }[];
  searchField?: { label: string; placeholder: string; maxLength?: number; submitLabel?: string };
  title?: string;
  children?: ReactNode;
  last24HoursHint?: string;
}) {
  const { t } = useTranslation();
  const { value, search, apply, selectTime, clear } = filters;
  const { time, sources, project, model, q } = value;
  const agentTrigger = useRef<HTMLButtonElement>(null);
  const modelTrigger = useRef<HTMLButtonElement>(null);
  const projectTrigger = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const extra = useAgentOptions(agentRange, open);
  const hasFilters = Boolean(sources.length || project || model || q?.trim());
  const modelLabel = models?.find(option => option.id === model)?.label ?? model;
  return <header className="@container/filters min-w-0">
    {title && <h1 className="sr-only">{title}</h1>}
    <div role="group" aria-label={t('usage.filter.conditions')} className="flex min-w-0 flex-wrap items-center gap-2">
      <DashboardTimeRangeControl {...time} last24HoursHint={last24HoursHint} onChange={selectTime} onCustomRangeChange={selectTime} />
      <ToolChannelSelect triggerRef={agentTrigger} showAll onOpenChange={setOpen}
        disabled={!agentRange && !agents.length && !sources.length}
        tools={agentRange && extra.data ? [...extra.data, ...agents] : agents} selectedTools={sources} onChange={sources => apply({ sources })}
        menuStatus={agentRange && extra.error ? <div role="status" className="flex items-center gap-1 p-1 text-xs">
          <span className="min-w-0 text-warning">{t('usage.filter.agentLoadError')}</span>
          <Button slot={null} size="sm" variant="ghost" className="shrink-0 !text-xs" onPress={extra.retry}>{t('usage.detail.retry')}</Button>
        </div> : agentRange && extra.loading && <p role="status" className="p-2 text-xs text-muted">{t('usage.filter.agentLoading')}</p>} />
      {searchField && <FilterSearch {...searchField} search={search}
        className="min-w-0 w-full @3xl/filters:w-56 @3xl/filters:[&:is(:lang(en),:lang(ja))]:w-76 [&[data-empty]_[data-slot=search-field-clear-button]]:hidden" />}
      {projects && <ProjectFilter triggerRef={projectTrigger} project={project ?? ''} display={displayProject} options={projects} onChange={project => apply({ project })} />}
      {models && <InsightSelect compact triggerRef={modelTrigger} label={t('usage.common.model')} value={model ?? ''}
        options={[{ id: '', label: t('usage.insights.modelAll') }, ...models]} onChange={model => apply({ model })} />}
      {children}
      {hasFilters && <div role="group" aria-label={t('usage.filter.selected')} className="panel-arrival flex w-full min-w-0 flex-wrap items-center gap-1">
        {q?.trim() && <FilterChip label={t('usage.activity.searchFilter', { query: q.trim() })} buttonProps={search.searchClearPress}
          onRemove={() => { search.clearSearch(); search.searchInput.current?.focus(); }} />}
        {sources.map(source => <FilterChip key={source} label={`Agent: ${sourceLabel(source)}`}
          onRemove={() => { apply({ sources: sources.filter(item => item !== source) }); agentTrigger.current?.focus(); }} />)}
        {project && <FilterChip label={`${t('usage.explorer.project')}: ${project}`}
          onRemove={() => { apply({ project: '' }); projectTrigger.current?.querySelector('button')?.focus(); }} />}
        {model && <FilterChip label={`${t('usage.common.model')}: ${modelLabel}`}
          onRemove={() => { apply({ model: '' }); modelTrigger.current?.focus(); }} />}
        <Button {...search.searchClearPress} variant="tertiary" size="sm" className="pressable-control !h-6 !min-h-6 !px-2 !text-[11px]"
          onPress={() => { clear(); (search.searchInput.current ?? agentTrigger.current)?.focus(); }}>{t('usage.activity.clearFilters')}</Button>
      </div>}
    </div>
  </header>;
}

function FilterChip({ label, onRemove, buttonProps }: { label: string; onRemove(): void; buttonProps?: Pick<ComponentProps<typeof Button>, 'onPointerDownCapture'> }) {
  const { t } = useTranslation();
  return <Button {...buttonProps} className="chip-arrival pressable-control !h-6 !min-h-6 max-w-full !gap-1 !px-2 !text-[11px]" variant="tertiary" size="sm" onPress={onRemove} aria-label={t('usage.activity.removeFilter', { label })}>
    <span className="min-w-0 truncate" title={label}>{label}</span><X className="size-3 shrink-0" aria-hidden />
  </Button>;
}
