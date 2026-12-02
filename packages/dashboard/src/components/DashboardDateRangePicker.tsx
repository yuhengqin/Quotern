import { useState } from 'react';
import { Calendar } from '@gravity-ui/icons';
import { Button, DateField, Label, Popover, RangeCalendar } from '@heroui/react';
import { Tooltip } from '@/components/Tooltip';
import { CalendarDate, parseDate } from '@internationalized/date';
import { I18nProvider } from 'react-aria';
import { useTranslation } from 'quotern-i18n/react';
import { CUSTOM_RANGE_LOOKBACK_DAYS, formatDashboardDateRange, isDashboardDateRange, type DashboardDateRange } from '@/lib/dashboard-date-range';
import { localDateDaysAgo, localDateNow } from '@/lib/stats-timezone';

export function DashboardDateRangePicker({ value, initialDays, disabled, onChange, gliding = false }: {
  value: DashboardDateRange | null;
  initialDays: number;
  disabled: boolean;
  onChange: (range: DashboardDateRange) => void;
  gliding?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? 'zh-CN';
  const [open, setOpen] = useState(false);
  const initial = value ?? { start: localDateDaysAgo(initialDays), end: localDateNow() };
  const [start, setStart] = useState<CalendarDate | null>(() => parseDate(initial.start));
  const [end, setEnd] = useState<CalendarDate | null>(() => parseDate(initial.end));
  const draft = start && end ? { start: start.toString(), end: end.toString() } : null;
  const valid = isDashboardDateRange(draft);
  const min = parseDate(localDateDaysAgo(CUSTOM_RANGE_LOOKBACK_DAYS));
  const max = parseDate(localDateNow());
  const selected = start && end && start.compare(end) <= 0 ? { start, end } : null;
  const changeOpen = (next: boolean) => {
    if (next) {
      setStart(parseDate(initial.start));
      setEnd(parseDate(initial.end));
    }
    setOpen(next);
  };
  const label = value ? t('usage.filter.customRangeValue', { range: formatDashboardDateRange(value) }) : t('usage.filter.customRange');

  return (
    <Popover isOpen={open} onOpenChange={changeOpen}>
      <Tooltip isDisabled={open || disabled}>
        <Button
          aria-label={label}
          aria-pressed={Boolean(value)}
          data-range-key="custom"
          className={`relative z-[1] !h-6 !min-h-6 !w-8 !min-w-8 shrink-0 rounded-full p-0 ${
            value
              ? gliding
                ? '!bg-transparent !text-accent-foreground'
                : '!bg-accent !text-accent-foreground'
              : '!bg-transparent text-muted hover:text-foreground'
          }`}
          isDisabled={disabled}
          isIconOnly
          size="sm"
          variant="ghost"
        >
          <Calendar aria-hidden className="size-4" />
        </Button>
        <Tooltip.Content placement="bottom">{label}</Tooltip.Content>
      </Tooltip>
      <Popover.Content className="!w-[560px] max-w-[calc(100vw-24px)] rounded-2xl border border-border bg-overlay p-0 shadow-surface" placement="bottom start" offset={8}>
        <Popover.Dialog aria-label={t('usage.filter.customRange')} className="p-4 outline-none">
          <I18nProvider locale={locale}>
            <RangeCalendar
              aria-label={t('usage.filter.chooseDates')}
              className="!w-full !max-w-none !border-0 !bg-transparent !p-0 !shadow-none"
              value={selected}
              defaultFocusedValue={parseDate(initial.end)}
              minValue={min}
              maxValue={max}
              onChange={(range) => { setStart(parseDate(range.start.toString())); setEnd(parseDate(range.end.toString())); }}
            >
              {({ state }) => (
                <div className="flex flex-col gap-4 sm:flex-row">
                  <div className="flex w-full flex-col gap-3 sm:w-48 sm:shrink-0">
                    <h2 className="text-sm font-medium">{t('usage.filter.customRange')}</h2>
                    <DateField value={start} onChange={setStart} minValue={min} maxValue={max}>
                      <Label className="text-xs text-muted">{t('usage.filter.startDate')}</Label>
                      <DateField.Group className="rounded-xl">
                        <DateField.Input>{(segment) => <DateField.Segment segment={segment} />}</DateField.Input>
                      </DateField.Group>
                    </DateField>
                    <DateField value={end} onChange={setEnd} minValue={min} maxValue={max}>
                      <div className="flex min-h-6 items-center justify-between gap-2">
                        <Label className="text-xs text-muted">{t('usage.filter.endDate')}</Label>
                        <Button slot={null} size="sm" variant="ghost" className="!h-6 !min-h-6 !min-w-0 rounded-md px-1.5 text-xs font-normal text-accent hover:bg-accent/10" onPress={() => {
                          const today = parseDate(localDateNow());
                          // Finish a pending calendar range before updating an existing end date.
                          if (state.anchorDate) state.selectDate(today);
                          else setEnd(today);
                          state.setFocusedDate(today);
                        }}>{t('usage.filter.endToday')}</Button>
                      </div>
                      <DateField.Group className="rounded-xl">
                        <DateField.Input>{(segment) => <DateField.Segment segment={segment} />}</DateField.Input>
                      </DateField.Group>
                    </DateField>
                    {state.anchorDate ? (
                      <p role="status" className="panel-arrival text-xs text-accent">{t('usage.filter.chooseEndDate')}</p>
                    ) : (
                      <p className="text-[11px] text-muted">{t('usage.filter.beijingHint')}</p>
                    )}
                    {!valid && <p role="alert" className="panel-arrival text-xs text-danger">{t('usage.filter.invalidDates')}</p>}
                    <div className="mt-auto flex justify-end gap-2 pt-1">
                      <Button slot={null} size="sm" variant="ghost" onPress={() => setOpen(false)}>{t('usage.filter.cancel')}</Button>
                      <Button slot={null} size="sm" isDisabled={!valid || Boolean(state.anchorDate)} onPress={() => {
                        if (draft && valid) { onChange(draft); setOpen(false); }
                      }}>{t('usage.filter.confirm')}</Button>
                    </div>
                  </div>
                  <div className="min-w-0 w-full sm:flex-1">
                    <RangeCalendar.Header>
                      <RangeCalendar.NavButton slot="previous" aria-label={t('usage.filter.previousMonth')} />
                      <RangeCalendar.Heading className="text-center" />
                      <RangeCalendar.NavButton slot="next" aria-label={t('usage.filter.nextMonth')} />
                    </RangeCalendar.Header>
                    <RangeCalendar.Grid weekdayStyle="narrow">
                      <RangeCalendar.GridHeader>{(day) => <RangeCalendar.HeaderCell>{day}</RangeCalendar.HeaderCell>}</RangeCalendar.GridHeader>
                      <RangeCalendar.GridBody>{(date) => <RangeCalendar.Cell date={date} />}</RangeCalendar.GridBody>
                    </RangeCalendar.Grid>
                  </div>
                </div>
              )}
            </RangeCalendar>
          </I18nProvider>
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}
