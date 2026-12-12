import { Button, Input, Label, ListBox, Modal, Select, Spinner, TextField } from '@heroui/react';
import { useMemo, useState } from 'react';
import { normalizeLocale } from 'quotern-i18n';
import { useTranslation } from 'quotern-i18n/react';
import { type ShareSnapshot } from '../hooks/ShareSnapshotContext';
import { useShareData } from '../hooks/useShareData';
import { useShareBackgrounds } from '../hooks/useShareBackgrounds';
import { buildShareSnapshot, SHARE_RANGE_OPTIONS, shareRangeLabel, type ShareFilters } from '../lib/share-snapshot';
import { normalizeSourceId } from '../lib/usage-filter';
import { MAX_SHARE_BACKGROUNDS } from '../lib/share-backgrounds';
import { ToolChannelSelect } from './DashboardFilter';
import { getShareCardVariant, SHARE_CARD_VARIANTS, ShareCardCarousel, type ShareCardVariant } from './ShareCardCarousel';
import { ShareCardActions } from './ShareCardActions';
import { ShareBackgroundPicker } from './ShareBackgroundPicker';
import { FilterSelectPopover } from './FilterMenu';
import { useShareReport } from '../hooks/useShareReport';
import { DEFAULT_SHARE_ASPECT, type ShareAspect } from '../lib/share-presentation';

import { registerMessages } from 'quotern-i18n';
import { shareMessages } from '../i18n/share-messages';

registerMessages(shareMessages);

export function ShareSession({ initial, activeIndex, onActiveIndexChange }: {
  initial: ShareSnapshot | null;
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = normalizeLocale(i18n.resolvedLanguage ?? i18n.language);
  const backgrounds = useShareBackgrounds();
  const [aspect, setAspect] = useState<ShareAspect>(DEFAULT_SHARE_ASPECT);
  const [userName, setUserName] = useState('');
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const variants = useMemo<ShareCardVariant[]>(() => [...SHARE_CARD_VARIANTS.map((variant) => ({ ...variant, label: t(`share.variant.${variant.id}`) })), ...(backgrounds.ready ? backgrounds.items : []).map((item) => ({
    id: item.id, label: item.name, color: '#100b35', theme: 'custom' as const, backgroundImage: item.image,
  }))], [backgrounds.items, backgrounds.ready, locale, t]);
  const customIndex = variants.findIndex((variant) => variant.id === backgrounds.selectedId);
  const currentIndex = customIndex >= 0 ? customIndex : activeIndex;
  const currentVariant = getShareCardVariant(currentIndex, variants);
  const selectVariant = (index: number) => {
    setDeletingId(null);
    if (index < SHARE_CARD_VARIANTS.length) {
      backgrounds.select(null);
      onActiveIndexChange(index);
    } else { backgrounds.select(variants[index].id); }
  };
  const [filters, setFilters] = useState<ShareFilters>(() => ({
    rangeDays: initial?.filters.rangeDays ?? 7,
    selectedDate: initial?.filters.selectedDate ?? null,
    dateRange: initial?.filters.dateRange ?? null,
    selectedSources: [...new Set((initial?.filters.selectedSources ?? []).map(normalizeSourceId))],
  }));
  const { data, loading, error, retry } = useShareData(initial, filters.rangeDays, filters.selectedDate, filters.dateRange);
  const cost = useShareReport(filters, Boolean(data) && !loading && !error);
  const preview = useMemo(() => {
    if (!data) return null;
    const report = cost.report;
    const snapshot = buildShareSnapshot(data, filters, locale, report?.breakdowns?.daily ? {
      rows: report.breakdowns.daily, limited: report.coverage?.limited, range: { start: report.fromDate, end: report.toDate },
    } : undefined);
    if (!report?.breakdowns) return snapshot;
    return { ...snapshot,
      summary: { ...snapshot.summary, totalTokens: report.summary.tokens, totalCostUsd: report.summary.knownCostUsd,
        inputTokens: report.summary.inputTokens, outputTokens: report.summary.outputTokens,
        cachedInputTokens: report.summary.cacheReadTokens, cacheCreationInputTokens: report.summary.cacheWriteTokens },
      details: {
        trend: snapshot.details.trend,
        sources: [...new Set(report.breakdowns.models.flatMap(row => row.source ? [row.source] : []))],
        models: report.breakdowns.models.map(row => ({ model: row.model ?? row.label, tokens: row.tokens })),
      },
    };
  }, [data, filters, locale, cost.report]);
  const costEvidence = data && !loading && !error && cost.report?.breakdowns && !cost.loading ? {
    knownCostUsd: cost.report.summary.knownCostUsd, tokens: cost.report.summary.tokens, unpricedTokens: cost.report.summary.costExplanation.unpricedTokens,
  } : null;
  const sources = [...new Set([
    ...(initial && !initial.loading && !initial.error ? initial.details?.sources ?? [] : []),
    ...filters.selectedSources,
    ...(preview?.tools.map((tool) => tool.source) ?? []),
  ].map(normalizeSourceId))];
  const inheritedDate = initial?.filters.selectedDate;
  const inheritedRange = initial?.filters.dateRange;
  const rangeValue = filters.selectedDate ? `date:${filters.selectedDate}` : filters.dateRange ? 'custom' : String(filters.rangeDays);
  const rangeLabel = filters.selectedDate ?? shareRangeLabel(filters.rangeDays, locale, filters.dateRange);
  const inheritedRangeLabel = shareRangeLabel(initial?.filters.rangeDays ?? 1, locale, inheritedRange);
  const disabled = loading || cost.loading || error !== null || !preview;

  return (
    <>
      <Modal.Body className="px-0 pb-0 pt-0 sm:px-2">
        <div className="flex flex-wrap items-center justify-center gap-2 pb-3 pe-9 sm:ps-9" aria-label={t('share.filterGroup')}>
          <Select
            aria-label={t('share.dateRange')}
            className="w-fit text-xs"
            value={rangeValue}
            variant="secondary"
            onChange={(key) => {
              if (key == null) return;
              const selectedDate = String(key).startsWith('date:') ? inheritedDate ?? null : null;
              const dateRange = String(key) === 'custom' || selectedDate ? inheritedRange ?? null : null;
              const rangeDays = selectedDate || dateRange ? initial!.filters.rangeDays : Number(key);
              setFilters((current) => ({ ...current, rangeDays, selectedDate, dateRange }));
            }}
          >
            <Label className="sr-only">{t('share.dateRangeShort')}</Label>
            <Select.Trigger className="!h-8 !min-h-8 !w-fit !items-center !py-0 ps-3 pe-8 !text-xs">
              <Select.Value className="!text-xs !leading-4" />
              <Select.Indicator />
            </Select.Trigger>
            <FilterSelectPopover className="w-44" placement="bottom start">
              <ListBox aria-label={t('share.dateRangeOptions')}>
                {SHARE_RANGE_OPTIONS.map((option) => (
                  <ListBox.Item id={String(option.days)} key={option.days} textValue={shareRangeLabel(option.days, locale)}>
                    {shareRangeLabel(option.days, locale)}<ListBox.ItemIndicator />
                  </ListBox.Item>
                ))}
                {inheritedRange && <ListBox.Item id="custom" textValue={inheritedRangeLabel}>
                  {inheritedRangeLabel}<ListBox.ItemIndicator />
                </ListBox.Item>}
                {inheritedDate && (
                  <ListBox.Item id={`date:${inheritedDate}`} textValue={inheritedDate}>
                    {inheritedDate}<ListBox.ItemIndicator />
                  </ListBox.Item>
                )}
              </ListBox>
            </FilterSelectPopover>
          </Select>
          <ToolChannelSelect
            ariaLabel={t('share.agentFilter')}
            tools={sources.map((source) => ({ source }))}
            selectedTools={filters.selectedSources}
            onChange={(selectedSources) => setFilters((current) => ({ ...current, selectedSources }))}
          />
        </div>
        <div className="mx-auto mb-3 grid max-w-xl grid-cols-[minmax(5rem,2fr)_minmax(0,3fr)] items-end gap-2 px-1 sm:grid-cols-2 sm:px-4">
          <Select aria-label={t('island.share.aspect')} value={aspect} onChange={key => { if (key) setAspect(key as ShareAspect); }}>
            <Label>{t('island.share.aspect')}</Label><Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
            <FilterSelectPopover><ListBox>{['2:3', '1:1', '4:5', '9:16'].map(value => <ListBox.Item key={value} id={value} textValue={value}>{value}<ListBox.ItemIndicator /></ListBox.Item>)}</ListBox></FilterSelectPopover>
          </Select>
          <TextField value={userName} onChange={setUserName} maxLength={40}>
            <Label>{t('island.share.author')}</Label><Input placeholder={t('share.poster.defaultUser')} />
          </TextField>
        </div>
        {cost.failed && <div className="mb-3 flex flex-wrap items-center justify-center gap-2 px-4">
          <p role="status" className="text-xs text-warning">{t('island.share.reportUnavailable')}</p>
          <Button size="sm" variant="secondary" onPress={cost.retry}>{t('share.retry')}</Button>
        </div>}
        <ShareBackgroundPicker aspect={aspect} library={backgrounds} selectedVariant={currentVariant}
          deletingId={deletingId} onCancelDelete={() => setDeletingId(null)}>
          {(onUpload, onAdjust) => <div className="relative w-full" aria-busy={loading}>
            <ShareCardCarousel activeIndex={currentIndex} onActiveIndexChange={selectVariant} variants={variants} disabled={backgrounds.loading || backgrounds.busy}
              aspect={aspect} costEvidence={costEvidence} userName={userName}
              onAddBackground={backgrounds.readOnly ? undefined : onUpload} addBackgroundDisabled={!backgrounds.ready}
              onAdjustBackground={onAdjust} onDeleteBackground={() => setDeletingId(currentVariant.id)}
              replaceBackground={backgrounds.items.length >= MAX_SHARE_BACKGROUNDS}
              rangeLabel={rangeLabel} reservedHeight={390} summary={preview?.summary ?? null}
              details={preview?.details} />
            {disabled && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 rounded-2xl bg-surface/90 p-6 text-center" role="status" aria-live="polite">
                {loading || cost.loading ? <><Spinner size="sm" /><span className="text-sm text-muted">{t('share.previewLoading')}</span></> : <>
                  <p className="text-sm text-muted">{error ? t('share.previewError') : t('share.previewEmpty')}</p>
                  <Button size="sm" variant="secondary" onPress={retry}>{t('share.retry')}</Button>
                </>}
              </div>
            )}
          </div>}
        </ShareBackgroundPicker>
      </Modal.Body>
      <Modal.Footer className="mt-3 shrink-0 flex-wrap justify-center">
        <ShareCardActions color={currentVariant.color} theme={currentVariant.theme} backgroundImage={currentVariant.backgroundImage} rangeLabel={rangeLabel}
          aspect={aspect} costEvidence={costEvidence} userName={userName}
          onExportSuccess={backgrounds.selectedId ? () => backgrounds.markUsed(currentVariant.id) : undefined}
          summary={preview?.summary ?? null} details={preview?.details} disabled={disabled || backgrounds.loading || backgrounds.busy} />
      </Modal.Footer>
    </>
  );
}
