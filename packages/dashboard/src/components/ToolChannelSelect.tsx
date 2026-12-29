import { useMemo, useRef, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'quotern-i18n/react';
import { Xmark } from '@gravity-ui/icons';
import { Button, ButtonGroup, Label, ListBox, Select } from '@heroui/react';
import { ProviderIcon } from '@/components/ProviderIcon';
import { sourceLabel } from '../lib/tokens';
import { agentSelection } from '../lib/page-filters';
import { FilterSelectPopover } from './FilterMenu';

/** The dashboard's single, compact multi-select entry point for tools. */
export function ToolChannelSelect({
  ariaLabel,
  triggerRef,
  onOpenChange,
  menuStatus,
  disabled = false,
  showAll = false,
  tools,
  selectedTools,
  onChange,
}: {
  ariaLabel?: string;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  onOpenChange?: (open: boolean) => void;
  menuStatus?: ReactNode;
  disabled?: boolean;
  showAll?: boolean;
  tools: { source: string; count?: number }[];
  selectedTools: string[];
  onChange: (sources: string[]) => void;
}) {
  const { t } = useTranslation();
  const sources = useMemo(
    () => [...new Set([...tools.map((tool) => tool.source), ...selectedTools])],
    [tools, selectedTools],
  );
  const hasSelection = selectedTools.length > 0;
  const ownTrigger = useRef<HTMLButtonElement>(null);
  const trigger = triggerRef ?? ownTrigger;
  const counts = new Map(tools.map(tool => [tool.source, tool.count]));

  return (
    <ButtonGroup className="shrink-0">
      <Select
        aria-label={ariaLabel ?? t('usage.filter.agent')}
        className="w-fit max-w-52 text-xs"
        selectionMode="multiple"
        isDisabled={disabled}
        onOpenChange={onOpenChange}
        value={showAll && !hasSelection ? ['all'] : selectedTools}
        variant="secondary"
        onChange={(keys) => {
          const next = Array.isArray(keys)
            ? keys.map(String)
            : keys == null
              ? []
              : [String(keys)];
          onChange(showAll ? agentSelection(next, selectedTools, sources) : next.filter(source => sources.includes(source)));
        }}
      >
        <Label className="sr-only">Agent</Label>
        <Select.Trigger
          ref={trigger}
          className={`!h-8 !min-h-8 !w-fit max-w-52 !items-center !py-0 ps-3 pe-8 !text-xs font-normal ${
            hasSelection ? '!rounded-r-none' : '!rounded-full'
          }`}
        >
          <Select.Value className="min-w-0 max-w-40 !text-xs !leading-4">
            {() => {
              if (selectedTools.length === 0) return t('usage.filter.allAgents');
              if (selectedTools.length > 1) return t('usage.filter.selectedAgents', { count: selectedTools.length });

              const [source] = selectedTools;
              return source ? (
                <span className="flex min-w-0 items-center gap-1.5">
                  <ProviderIcon provider={source} size={18} />
                  <span className="truncate">{sourceLabel(source)}</span>
                </span>
              ) : t('usage.filter.allAgents');
            }}
          </Select.Value>
          <Select.Indicator className="size-3.5 text-muted" />
        </Select.Trigger>
        <FilterSelectPopover
          className={showAll ? 'w-64 rounded-xl bg-surface shadow-md' : 'w-50 rounded-xl bg-surface shadow-md'}
          placement="bottom start"
        >
          <ListBox aria-label={t('usage.filter.agentList')} selectionMode="multiple">
            {showAll && <ListBox.Item id="all" textValue={t('usage.filter.allAgents')} className="text-xs">
              {t('usage.filter.allAgents')}<ListBox.ItemIndicator />
            </ListBox.Item>}
            {sources.map((source) => (
              <ListBox.Item
                className="py-1 rounded-lg px-1.5 text-xs gap-2!"
                id={source}
                key={source}
                textValue={sourceLabel(source)}
              >
                <span className="flex size-6 shrink-0 items-center justify-center rounded-md ">
                  <ProviderIcon provider={source} size={18} />
                </span>
                <span className="min-w-0 flex-1 truncate font-medium">
                  {sourceLabel(source)}
                </span>
                {counts.has(source) && counts.get(source) !== undefined && <span className="ms-auto shrink-0 text-[11px] tabular-nums text-muted">
                  {t('usage.activity.sessionCount', { count: counts.get(source) })}
                </span>}
                <ListBox.ItemIndicator />
              </ListBox.Item>
            ))}
          </ListBox>
          {menuStatus}
        </FilterSelectPopover>
      </Select>
      {hasSelection ? (
        <Button
          aria-label={t('usage.filter.clearAgents')}
          className="!h-8 !min-h-8 !w-8 !min-w-8 !rounded-l-none !rounded-r-full p-0"
          size="sm"
          isIconOnly
          variant="tertiary"
          onPress={() => {
            onChange([]);
            trigger.current?.focus();
          }}
        >
          <ButtonGroup.Separator />
          <Xmark className="size-3.5" />
        </Button>
      ) : null}
    </ButtonGroup>
  );
}
