import { startTransition, useLayoutEffect, useOptimistic, useRef, useState } from 'react';
import { Xmark } from '@gravity-ui/icons';
import { Button } from '@heroui/react';
import { useTranslation } from 'quotern-i18n/react';
import { DASHBOARD_RANGE_DAYS, type DashboardRange } from '../lib/dashboard-range';
import { formatDashboardDateRange, type DashboardDateRange } from 'quotern-core/dashboard-range';
import { DashboardDateRangePicker } from './DashboardDateRangePicker';
import { Tooltip } from './Tooltip';

const RANGE_OPTIONS: readonly { id: DashboardRange; label: string }[] = [
  { id: 'today', label: '' },
  { id: 'last-24-hours', label: '1D' },
  { id: 'last-7-days', label: '7D' },
  { id: 'last-30-days', label: '30D' },
  { id: 'last-90-days', label: '90D' },
];

/** Shared calendar presets and custom picker; the caller owns query scope. */
export function DashboardTimeRangeControl({ value, onChange, customRange = null, onCustomRangeChange, disabled = false, last24HoursHint }: {
  value: DashboardRange;
  onChange: (value: DashboardRange) => void;
  customRange?: DashboardDateRange | null;
  onCustomRangeChange: (range: DashboardDateRange) => void;
  disabled?: boolean;
  last24HoursHint?: string;
}) {
  const { t } = useTranslation();
  const [selectedRange, setSelectedRange] = useOptimistic(value);
  const activeKey = customRange ? 'custom' : selectedRange;
  const groupRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLSpanElement>(null);
  const prevKeyRef = useRef<string>(activeKey);
  const prevBoxRef = useRef<{ left: number; top: number; width: number } | null>(null);
  const animRef = useRef<Animation | null>(null);
  const seqRef = useRef(0);
  const [glidingKey, setGlidingKey] = useState<string | null>(null);

  useLayoutEffect(() => {
    const group = groupRef.current;
    if (!group) return;
    const target = group.querySelector<HTMLElement>(`[data-range-key="${activeKey}"]`);
    if (!target) {
      prevKeyRef.current = activeKey;
      return;
    }
    const nextBox = { left: target.offsetLeft, top: target.offsetTop, width: target.offsetWidth };
    const prevKey = prevKeyRef.current;
    const prevBox = prevBoxRef.current;
    prevKeyRef.current = activeKey;
    prevBoxRef.current = nextBox;

    const reduce = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduce || prevKey === activeKey || !prevBox || Math.abs(prevBox.top - nextBox.top) > 4 || nextBox.width <= 0) {
      animRef.current?.cancel();
      setGlidingKey(null);
      return;
    }

    // Capture current in-flight visual position if already gliding for seamless interruption.
    let fromLeft = prevBox.left;
    let fromWidth = prevBox.width;
    if (pillRef.current && animRef.current?.playState === 'running') {
      const groupRect = group.getBoundingClientRect();
      const pillRect = pillRef.current.getBoundingClientRect();
      if (pillRect.width > 0) {
        fromLeft = pillRect.left - groupRect.left;
        fromWidth = pillRect.width;
      }
    }
    animRef.current?.cancel();
    setGlidingKey(activeKey);

    const seq = ++seqRef.current;
    requestAnimationFrame(() => {
      if (seq !== seqRef.current) return;
      const pill = pillRef.current;
      if (!pill) {
        setGlidingKey(null);
        return;
      }
      pill.style.width = `${nextBox.width}px`;
      pill.style.transform = `translateX(${nextBox.left}px)`;
      const sx = fromWidth / nextBox.width;
      const animation = pill.animate(
        [
          { transform: `translateX(${fromLeft}px) scaleX(${sx})`, transformOrigin: 'left center' },
          { transform: `translateX(${nextBox.left}px) scaleX(1)`, transformOrigin: 'left center' },
        ],
        { duration: 180, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
      );
      animRef.current = animation;
      const finish = () => {
        if (seq === seqRef.current) {
          animRef.current = null;
          setGlidingKey(null);
        }
      };
      animation.onfinish = finish;
      animation.oncancel = () => {
        if (seq === seqRef.current) animRef.current = null;
      };
    });
  }, [activeKey]);

  const handleSelect = (nextRange: DashboardRange) => {
    startTransition(() => {
      setSelectedRange(nextRange);
      onChange(nextRange);
    });
  };
  return <div className="flex min-w-0 flex-wrap items-center gap-2">
    <div ref={groupRef} className="relative flex shrink-0 items-center rounded-full bg-surface-secondary p-0.5" role="group" aria-label={t('usage.filter.timeRange')}>
      <span
        ref={pillRef}
        aria-hidden="true"
        className={`pointer-events-none absolute left-0 top-0.5 h-6 rounded-full bg-accent ${glidingKey === activeKey ? 'opacity-100' : 'opacity-0'}`}
      />
      {RANGE_OPTIONS.map(option => {
        const isActive = !customRange && selectedRange === option.id;
        const button = (
          <Button
            aria-pressed={isActive}
            data-range-key={option.id}
            className={`relative z-[1] !h-6 !min-h-6 !min-w-0 rounded-full px-3 text-xs font-normal ${
              isActive
                ? glidingKey === option.id
                  ? '!bg-transparent !text-accent-foreground'
                  : '!bg-accent !text-accent-foreground'
                : '!bg-transparent text-muted hover:text-foreground'
            }`}
            isDisabled={disabled}
            key={option.id}
            size="sm"
            variant="ghost"
            onPress={() => handleSelect(option.id)}
          >{option.id === 'today' ? t('usage.range.today') : option.label}</Button>
        );
        if (option.id === 'last-24-hours') {
          return (
            <Tooltip key={option.id} isDisabled={disabled}>
              {button}
              <Tooltip.Content placement="bottom">{last24HoursHint ?? t('usage.range.last24HoursHint')}</Tooltip.Content>
            </Tooltip>
          );
        }
        return button;
      })}
      <DashboardDateRangePicker
        value={customRange}
        initialDays={DASHBOARD_RANGE_DAYS[selectedRange]}
        disabled={disabled}
        onChange={onCustomRangeChange}
        gliding={glidingKey === 'custom'}
      />
    </div>
    {customRange && (
      <span className="chip-arrival inline-flex items-center gap-1 rounded-full bg-surface-secondary py-0.5 ps-2.5 pe-1 text-xs text-muted">
        <span className="tabular-nums">{formatDashboardDateRange(customRange)}</span>
        <button
          type="button"
          disabled={disabled}
          aria-label={t('usage.filter.clearCustomRange')}
          onClick={() => {
            handleSelect(selectedRange);
            groupRef.current?.querySelector<HTMLButtonElement>(`[data-range-key="${selectedRange}"]`)?.focus();
          }}
          className="pressable-control inline-flex size-5 items-center justify-center rounded-full text-muted hover:bg-default hover:text-foreground focus-visible:outline-2 focus-visible:outline-accent disabled:pointer-events-none disabled:opacity-40"
        >
          <Xmark className="size-3" aria-hidden="true" />
        </button>
      </span>
    )}
  </div>;
}
