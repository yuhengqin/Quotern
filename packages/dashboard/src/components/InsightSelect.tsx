import type { Ref } from 'react';
import { Label, ListBox, Select } from '@heroui/react';
import { FilterSelectPopover } from './FilterMenu';

/** Single-value analysis filters. Toolbar values identify the filter without a visible label. */
export function InsightSelect({ label, value, options, onChange, triggerRef, compact = false }: {
  label: string;
  value: string;
  options: Array<{ id: string; label: string }>;
  onChange(value: string): void;
  compact?: boolean;
  triggerRef?: Ref<HTMLButtonElement>;
}) {
  return <Select aria-label={label} value={value} onChange={key => { if (key !== null) onChange(String(key)); }}
    variant={compact ? 'secondary' : 'primary'} className={compact ? 'min-w-0 max-w-60' : 'min-w-36 max-w-full'}>
    <Label className={compact ? 'sr-only' : 'text-xs text-muted'}>{label}</Label>
    <Select.Trigger ref={triggerRef} className={compact ? '!h-8 !min-h-8 !w-fit max-w-full !items-center !py-0 !text-xs' : 'h-9 min-h-9 max-w-64'}>
      <Select.Value className={compact ? 'min-w-0 truncate !text-xs !leading-4' : 'truncate text-sm leading-5'} />
      <Select.Indicator />
    </Select.Trigger>
    <FilterSelectPopover className="w-72">
      <ListBox aria-label={label}>
        {options.map(option => <ListBox.Item key={option.id} id={option.id} textValue={option.label} className={compact ? 'text-xs' : undefined}>
          <span className="min-w-0 [overflow-wrap:anywhere]">{option.label}</span><ListBox.ItemIndicator />
        </ListBox.Item>)}
      </ListBox>
    </FilterSelectPopover>
  </Select>;
}
