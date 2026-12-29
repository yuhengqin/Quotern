import { useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Button } from '@heroui/react';
import { X } from 'lucide-react';
import { useTranslation } from 'quotern-i18n/react';
import type { DashboardDateRange } from 'quotern-core/dashboard-range';
import { useSessionList } from '@/hooks/useSessionList';
import { usePageFilters, type PageFilterController } from '../hooks/usePageFilters';
import { insightFilterPatch, insightRangeControl, type InsightRange } from '../lib/insight-range';
import { modelFilterOptions, type CountedFilterValue, type ProjectFilterData } from '../lib/page-filters';
import { sessionActivityFacets } from '../lib/session-activity';
import { parseSessionPageSearch, type SessionPageSearch } from '../lib/session-page';
import { sourceLabel } from '../lib/tokens';
import { DashboardTimeRangeControl } from './DashboardTimeRangeControl';
import { FilterSearch } from './FilterSearch';
import { ProjectFilter } from './ProjectFilter';
import { InsightSelect } from './InsightSelect';
import { ToolChannelSelect } from './ToolChannelSelect';
import { HelpPopover } from './HelpPopover';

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

interface PageFilterBarProps {
  filters: PageFilterController;
  agents: readonly (string | CountedFilterValue)[];
  agentRange?: AgentRange;
  projects?: ProjectFilterData;
  models?: readonly string[];
  searchField?: { label: string; placeholder: string; maxLength?: number; submitLabel?: string };
  sort?: Pick<ComponentProps<typeof InsightSelect>, 'label' | 'value' | 'options' | 'onChange'>;
  title?: string;
  children?: ReactNode;
  last24HoursHint?: string;
}

/** Task and performance routes share the same date, source and URL conventions. */
export function InsightFilterBar({ search, rolling, onChange, help, ...props }: Pick<PageFilterBarProps,
  'title' | 'agents' | 'projects' | 'models' | 'searchField' | 'sort'> & {
  search: InsightRange & { source: string; project?: string; model?: string; q?: string };
  rolling: DashboardDateRange | null;
  onChange: (patch: ReturnType<typeof insightFilterPatch>) => void;
  help: string;
}) {
  const { t } = useTranslation();
  const filters = usePageFilters({
    time: insightRangeControl(search), sources: search.source.split(',').filter(Boolean), project: search.project ?? '',
    ...(props.searchField && { q: search.q ?? '' }), ...(props.models && { model: search.model ?? '' }),
  }, patch => onChange(insightFilterPatch(patch)));
  return <PageFilterBar {...props} filters={filters} last24HoursHint={t('usage.range.last24Hours')}
    agentRange={{ days: search.days, dateRange: rolling ?? search.period }}>
    <HelpPopover title={t('insights.basis')} showTitle><p>{help}</p></HelpPopover>
  </PageFilterBar>;
}

export function PageFilterBar({ filters, agents, agentRange, projects, models, searchField, sort, title, children, last24HoursHint }: PageFilterBarProps) {
  const { t } = useTranslation();
  const { value, search, apply, selectTime, clear } = filters;
  const { time, sources, project, model, q } = value;
  const agentTrigger = useRef<HTMLButtonElement>(null);
  const modelTrigger = useRef<HTMLButtonElement>(null);
  const projectTrigger = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const extra = useAgentOptions(agentRange, open);
  const hasFilters = Boolean(sources.length || project || model || q?.trim());
  const tools = useMemo(() => agents.map(item => typeof item === 'string' ? { source: item } : { source: item.value, count: item.count }), [agents]);
  const modelLabel = (value: string) => value === 'unknown' ? t('insights.unknown') : value;
  const modelIds = useMemo(() => models && modelFilterOptions(models, model ?? ''), [models, model]);
  const projectName = (value: string) => projects?.unit === 'samples' && value === 'unknown' ? t('insights.unknown') : value;
  return <header className="@container/filters min-w-0">
    {title && <h1 className="sr-only">{title}</h1>}
    <div role="group" aria-label={t('usage.filter.conditions')} className="flex min-w-0 flex-wrap items-center gap-2">
      <DashboardTimeRangeControl {...time} last24HoursHint={last24HoursHint} onChange={selectTime} onCustomRangeChange={selectTime} />
      <ToolChannelSelect triggerRef={agentTrigger} showAll onOpenChange={setOpen}
        disabled={!agentRange && !agents.length && !sources.length}
        tools={agentRange && extra.data ? [...extra.data, ...tools] : tools} selectedTools={sources} onChange={sources => apply({ sources })}
        menuStatus={agentRange && extra.error ? <div role="status" className="flex items-center gap-1 p-1 text-xs">
          <span className="min-w-0 text-warning">{t('usage.filter.agentLoadError')}</span>
          <Button slot={null} size="sm" variant="ghost" className="shrink-0 !text-xs" onPress={extra.retry}>{t('usage.detail.retry')}</Button>
        </div> : agentRange && extra.loading && <p role="status" className="p-2 text-xs text-muted">{t('usage.filter.agentLoading')}</p>} />
      {searchField && <FilterSearch {...searchField} search={search}
        className="min-w-0 w-full @3xl/filters:w-56 @3xl/filters:[&:is(:lang(en),:lang(ja))]:w-76 [&[data-empty]_[data-slot=search-field-clear-button]]:hidden" />}
      {projects && <ProjectFilter triggerRef={projectTrigger} project={project ?? ''} data={projects} projectName={projectName} onChange={project => apply({ project })} />}
      {modelIds && <InsightSelect compact triggerRef={modelTrigger} label={t('usage.common.model')} value={model ?? ''}
        options={[{ id: '', label: t('usage.insights.modelAll') }, ...modelIds.map(id => ({ id, label: modelLabel(id) }))]} onChange={model => apply({ model })} />}
      {sort && <InsightSelect compact {...sort} />}
      {children}
      {hasFilters && <div role="group" aria-label={t('usage.filter.selected')} className="panel-arrival flex w-full min-w-0 flex-wrap items-center gap-1">
        {q?.trim() && <FilterChip label={t('usage.activity.searchFilter', { query: q.trim() })} buttonProps={search.searchClearPress}
          onRemove={() => { search.clearSearch(); search.searchInput.current?.focus(); }} />}
        {sources.map(source => <FilterChip key={source} label={`Agent: ${sourceLabel(source)}`}
          onRemove={() => { apply({ sources: sources.filter(item => item !== source) }); agentTrigger.current?.focus(); }} />)}
        {project && <FilterChip label={`${t('usage.explorer.project')}: ${projectName(project)}`}
          onRemove={() => { apply({ project: '' }); projectTrigger.current?.querySelector('button')?.focus(); }} />}
        {model && <FilterChip label={`${t('usage.common.model')}: ${modelLabel(model)}`}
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
