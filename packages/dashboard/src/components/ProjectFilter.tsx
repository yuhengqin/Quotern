import { useMemo, useRef, type Ref } from 'react';
import { Autocomplete, Button, Label, ListBox, SearchField, useFilter } from '@heroui/react';
import { useTranslation } from 'quotern-i18n/react';
import { sessionProjectDisplay } from '../lib/session-list-display';
import { projectFilterOptions, type ProjectFilterData } from '../lib/page-filters';
import { FilterAutocompletePopover, FilterMenuItem } from './FilterMenu';

const countLabels = {
  sessions: 'usage.activity.sessionCount',
  tasks: 'usage.filter.taskCount',
  samples: 'usage.filter.sampleCount',
} as const;

export function ProjectFilter({ project, data, onChange, triggerRef, projectName }: {
  project: string;
  data: ProjectFilterData;
  onChange: (value: string) => void;
  triggerRef?: Ref<HTMLDivElement>;
  projectName: (value: string) => string;
}) {
  const { t } = useTranslation();
  const search = useRef<HTMLInputElement>(null);
  const { values, counts, unit } = data;
  const options = useMemo(() => projectFilterOptions(values, project, counts), [values, project, counts]);
  const display = (value: string) => sessionProjectDisplay(projectName(value));
  const { contains } = useFilter({ sensitivity: 'base' });
  const label = t('usage.explorer.project');
  const all = t('usage.explorer.allProjects');
  const placeholder = t('usage.activity.searchProjects');
  return <Autocomplete aria-label={label} selectionMode="single" value={project ? `project:${project}` : 'all'}
    onChange={key => { if (typeof key === 'string') onChange(key === 'all' ? '' : key.slice('project:'.length)); }}
    variant="secondary" className="min-w-0 max-w-56">
    <Label className="sr-only">{label}</Label>
    <Autocomplete.Trigger ref={triggerRef} className="!h-8 !min-h-8 !w-fit max-w-full !items-center !py-0 !text-xs [&>button]:absolute [&>button]:inset-0 [&>button]:w-full [&>button]:rounded-[inherit]">
      <Autocomplete.Value className="truncate !text-xs !leading-4">
        {() => <span title={project || undefined}>{project ? display(project) : all}</span>}
      </Autocomplete.Value>
      <Autocomplete.Indicator />
    </Autocomplete.Trigger>
    <FilterAutocompletePopover className="w-72">
      <Autocomplete.Filter filter={(value, query) => contains(value, query) || contains(display(value), query)}>
        <SearchField aria-label={placeholder} autoFocus variant="secondary">
          <SearchField.Group className="!h-8 !min-h-8">
            <SearchField.SearchIcon /><SearchField.Input ref={search} className="!text-xs" placeholder={placeholder} /><SearchField.ClearButton />
          </SearchField.Group>
        </SearchField>
        <ListBox aria-label={label} renderEmptyState={() => <p className="p-3 text-xs text-muted">{t('usage.activity.noMatchingProjects')}</p>}>
          <FilterMenuItem id="all" textValue={all} className="text-xs" />
          {options.map(({ value, count }) => <FilterMenuItem id={`project:${value}`} key={value} textValue={value} className="text-xs"
            countLabel={count === undefined ? undefined : t(countLabels[unit], { count })}>
            <span className="min-w-0 truncate" title={value}>{display(value)}</span>
          </FilterMenuItem>)}
        </ListBox>
      </Autocomplete.Filter>
      {project && <Button slot={null} size="sm" variant="tertiary" className="mt-1 w-full shrink-0 !text-xs" onPress={() => {
        onChange('');
        search.current?.focus();
      }}>{t('usage.activity.clearProject')}</Button>}
    </FilterAutocompletePopover>
  </Autocomplete>;
}
