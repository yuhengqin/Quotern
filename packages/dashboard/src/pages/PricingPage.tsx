import { useSectionFilter, useSectionVisit } from '../hooks/useSectionHistory';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Xmark } from '@gravity-ui/icons';
import { Check, Columns2 } from 'lucide-react';
import { Button, Label, ListBox, SearchField, Select, Skeleton, Toast, ToastQueue } from '@heroui/react';
import { useTranslation } from 'quotern-i18n/react';
import { registerMessages } from 'quotern-i18n';
import { PricingList } from '../components/PricingList';
import { pricingMessages } from '../i18n/pricing-messages';
import { PricingCalculator, PricingProviderFilter, PricingSortSelect, PricingScenarioSummary } from '../components/PricingTools';
import { PricingComparison } from '../components/PricingComparison';
import { FilterSelectPopover } from '../components/FilterMenu';
import { PricingMoreFilters, EMPTY_PRICING_FILTERS, type PricingAdvancedFilters } from '../components/PricingMoreFilters';
import { StatusBanner } from '../components/StatusBanner';
import { usePricingCurrency } from '../hooks/usePricingCurrency';
import { formatPricingExchangeRate } from '../lib/pricing-currency';
import { formatPricingReleaseDate } from '../lib/pricing-display';
import { fetchModelBreakdown, fetchPricingCatalog, type ModelBreakdownRow } from '../lib/api';
import type { PricingCatalogResponse } from '../lib/pricing-data';
import { DATA_SYNCED_EVENT } from '../lib/shell-events';
import { subscribeAutomaticRefresh } from '../lib/dashboard-refresh';
import { filterPricingCatalog, formatContextWindow } from '../lib/pricing-filters';
import { filterAndSortPricingGroups, getPrimaryPricingVariant, groupPricingCatalog } from '../lib/pricing-groups';
import {
  addPricingUsage, filterDirectPricingCatalog, getPricingModelName, getPricingProvider,
  DEFAULT_PRICING_SORT,
  type PricingSortDescriptor,
} from '../lib/pricing-catalog';
import { DEFAULT_PRICING_SCENARIO, MAX_COMPARISON_MODELS, togglePricingComparison } from '../lib/pricing-workbench';
import { filterSessionPricingGroups, parsePricingSearch } from '../lib/pricing-selection';
import { HelpPopover } from '../components/HelpPopover';
import { ManualPricingEditor } from '../components/ManualPricingEditor';
import { isDemoMode } from '@/lib/demo-runtime';

registerMessages(pricingMessages);

const MIN_COMPARISON_MODELS = 2;

function ActiveFilter({ children, onRemove, label }: { children: ReactNode; onRemove: () => void; label: string }) {
  const { t } = useTranslation();
  return <Button className="!h-6 !min-h-6 max-w-full !gap-1 !px-2 !text-[11px]" variant="tertiary" size="sm" onPress={onRemove} aria-label={t('pricing.filters.remove', { label })}>
    <span className="min-w-0 truncate">{children}</span><Xmark className="size-3 shrink-0" aria-hidden />
  </Button>;
}

export function PricingPage({ loadUsage = fetchModelBreakdown, loadCatalog = fetchPricingCatalog }: {
  loadUsage?: (days: number) => Promise<{ models: ModelBreakdownRow[] }>;
  loadCatalog?: () => Promise<PricingCatalogResponse>;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  const pricingSearch = useMemo(() => parsePricingSearch(search), [search]);
  const { q: initialQuery, models: sessionModels } = pricingSearch;
  const [query, setInput] = useState(initialQuery);
  const [debouncedQuery, setDebouncedQuery] = useState(initialQuery);
  const [providerFilters, setProviderFilters] = useSectionFilter<string[]>('pricing.providerFilters', []);
  const [advancedFilters, setAdvancedFilters] = useSectionFilter<PricingAdvancedFilters>('pricing.advancedFilters', EMPTY_PRICING_FILTERS);
  const [sort, setSort] = useSectionFilter<PricingSortDescriptor>('pricing.sort', DEFAULT_PRICING_SORT);
  const [usedOnly, setUsedOnly] = useSectionFilter('pricing.usedOnly', false);
  const [scenario, setScenario] = useSectionFilter('pricing.scenario', DEFAULT_PRICING_SCENARIO);
  const [estimateEnabled, setEstimateEnabled] = useSectionFilter('pricing.estimateEnabled', false);
  const [selected, setSelected] = useSectionFilter<string[]>('pricing.selected', []);
  const [selectedChannels, setSelectedChannels] = useSectionFilter<Record<string, string>>('pricing.selectedChannels', {});
  const [comparisonOpen, setComparisonOpen] = useState(false);
  const comparisonStatusId = useId();
  const [toastQueue] = useState(() => new ToastQueue({ maxVisibleToasts: 1 }));
  const comparisonLimitToast = useRef<string | null>(null);
  const [catalog, setCatalog] = useState<PricingCatalogResponse | null>(null);
  const [usage, setUsage] = useState<ModelBreakdownRow[]>([]);
  const [hasUsageReading, setHasUsageReading] = useState(false);
  const [usageStatus, setUsageStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [usageRetry, setUsageRetry] = useState(0);
  const [editingModel, setEditingModel] = useState<string | null>(null);
  const editorTrigger = useRef<HTMLButtonElement>(null), editorReturn = useRef<HTMLElement | null>(null);
  const editModel = (id: string) => { editorReturn.current = document.activeElement as HTMLElement | null; setEditingModel(id); };
  const closeEditor = () => { setEditingModel(null); requestAnimationFrame(() => { (editorReturn.current?.isConnected ? editorReturn.current : editorTrigger.current)?.focus({ preventScroll: true }); }); };
  const { currency, setCurrency, exchangeRate, exchangeStatus, refreshExchangeRate, setManualExchangeRate } = usePricingCurrency();

  useEffect(() => { setInput(initialQuery); }, [initialQuery]);
  const setQuery = (q: string) => {
    setInput(q);
    void navigate({
      to: '/pricing', search: previous => ({ ...parsePricingSearch(previous), q }),
      replace: true, resetScroll: false,
    });
  };
  useEffect(() => {
    const timeout = window.setTimeout(() => setDebouncedQuery(query), 160);
    return () => window.clearTimeout(timeout);
  }, [query]);
  useEffect(() => {
    let cancelled = false;
    let sequence = 0;
    let pendingRefresh: ReturnType<typeof setTimeout> | undefined;
    setLoading(true);
    setError(false);
    const refresh = () => {
      clearTimeout(pendingRefresh);
      const request = ++sequence;
      void loadCatalog().then(data => {
        if (!cancelled && request === sequence) {
          setCatalog(data); setError(false);
          if (data.refreshing) pendingRefresh = setTimeout(refresh, 1_000);
        }
      }).catch(() => {
        if (!cancelled && request === sequence) setError(true);
      }).finally(() => { if (!cancelled && request === sequence) setLoading(false); });
    };
    refresh();
    const stopAutomatic = subscribeAutomaticRefresh(() => {
      if (document.visibilityState === 'visible') refresh();
    }, { readOnly: isDemoMode(), intervalMs: 60_000 });
    window.addEventListener(DATA_SYNCED_EVENT, refresh);
    return () => { cancelled = true; stopAutomatic(); clearTimeout(pendingRefresh); window.removeEventListener(DATA_SYNCED_EVENT, refresh); };
  }, [loadCatalog, retry]);
  useEffect(() => {
    let cancelled = false;
    let sequence = 0;
    setUsageStatus('loading');
    const refresh = () => {
      const current = ++sequence;
      void loadUsage(30).then(data => {
        if (!cancelled && current === sequence) { setUsage(data.models); setHasUsageReading(true); setUsageStatus('ready'); }
      }).catch(() => {
        if (!cancelled && current === sequence) setUsageStatus('error');
      });
    };
    refresh(); window.addEventListener(DATA_SYNCED_EVENT, refresh);
    return () => { cancelled = true; window.removeEventListener(DATA_SYNCED_EVENT, refresh); };
  }, [loadUsage, usageRetry]);

  const directModels = useMemo(() => addPricingUsage(filterDirectPricingCatalog(catalog?.models ?? []), usage, catalog?.matching), [catalog, usage]);
  const hasUsage = directModels.some(row => (row.usageTokens ?? 0) > 0);
  const providers = useMemo(() => {
    const unique = new Map<string, ReturnType<typeof getPricingProvider>>();
    for (const row of directModels) {
      const provider = getPricingProvider(row.model);
      unique.set(provider.key, provider);
    }
    return [...unique.values()].sort((a, b) => a.label.localeCompare(b.label));
  }, [directModels]);
  const modelGroups = useMemo(() => groupPricingCatalog(directModels), [directModels]);
  const sessionFilter = useMemo(() => filterSessionPricingGroups(modelGroups, sessionModels ?? [], catalog?.matching), [modelGroups, sessionModels, catalog?.matching]);
  const scopedRows = useMemo(() => sessionFilter.groups.flatMap(group => group.entries), [sessionFilter]);
  const groups = useMemo(() => filterAndSortPricingGroups(groupPricingCatalog(filterPricingCatalog(scopedRows, { ...advancedFilters, providers: providerFilters })), debouncedQuery, sort, usedOnly), [scopedRows, debouncedQuery, sort, providerFilters, advancedFilters, usedOnly]);
  const selectedGroups = useMemo(() => selected.flatMap(id => modelGroups.find(group => group.id === id) ?? []), [selected, modelGroups]);
  const canCompare = selectedGroups.length >= MIN_COMPARISON_MODELS;
  const [cachedComparison, setCachedComparison] = useState<{ groups: typeof selectedGroups; channels: typeof selectedChannels } | null>(null);
  useEffect(() => {
    if (canCompare) setCachedComparison({ groups: selectedGroups, channels: selectedChannels });
  }, [canCompare, selectedGroups, selectedChannels]);
  const comparisonSource = canCompare ? { groups: selectedGroups, channels: selectedChannels } : cachedComparison;
  const toggleComparison = (id: string) => {
    if (!selected.includes(id) && selected.length >= MAX_COMPARISON_MODELS) {
      const notice = { title: <strong className="font-semibold">{t('pricing.compare.limit', { count: MAX_COMPARISON_MODELS })}</strong>, variant: 'default' as const };
      if (!comparisonLimitToast.current) {
        comparisonLimitToast.current = toastQueue.add(notice, { timeout: 2500, onClose: () => { comparisonLimitToast.current = null; } });
      }
      return;
    }
    const group = groups.find(item => item.id === id);
    if (!selected.includes(id) && selected.length < MAX_COMPARISON_MODELS && group) {
      setSelectedChannels(current => ({ ...current, [id]: getPrimaryPricingVariant(group).id }));
    }
    setSelected(current => togglePricingComparison(current, id));
  };
  useSectionVisit('/pricing', pricingSearch, !loading && usageStatus !== 'loading');
  const channelCount = groups.reduce((sum, group) => sum + group.entries.length, 0);
  const hasFilterChips = Boolean(sessionModels?.length || query.trim() || providerFilters.length > 0 || advancedFilters.minContext || advancedFilters.releasedAfter || advancedFilters.releasedBefore || usedOnly);
  const providerName = (key: string) => {
    const provider = providers.find(item => item.key === key);
    return provider?.key === 'unknown' ? t('pricing.provider.other') : provider?.label ?? key;
  };
  const clearSessionModels = (q = query) => { void navigate({ to: '/pricing', search: { q } }); };
  const clearFilters = () => {
    if (sessionModels?.length) clearSessionModels('');
    else setQuery('');
    setDebouncedQuery('');
    setProviderFilters([]);
    setAdvancedFilters(EMPTY_PRICING_FILTERS);
    setUsedOnly(false);
  };
  const tableTimestamp = catalog?.generatedAt ?? catalog?.updatedAt;
  const dateLabel = tableTimestamp && Number.isFinite(Date.parse(tableTimestamp)) ? new Date(tableTimestamp).toLocaleString(locale, { hour12: false }) : t('pricing.summary.unknownDate');
  const tableDateKind = catalog?.generatedAt ? t('pricing.summary.generatedAt') : t('pricing.summary.updatedAt');
  const rateNote = currency === 'CNY' ? t('pricing.summary.rateNote') : '';

  return (
    <section className="flex h-[calc(100dvh-8rem-var(--desktop-titlebar-height,0px))] min-h-0 min-w-0 flex-col gap-3">
      <Toast.Provider placement="top" queue={toastQueue} width={240} className="top-12 !w-60 !min-w-0 max-w-[calc(100vw-2rem)]" />
      <h1 className="sr-only">{t('pricing.title')}</h1>
      <div aria-label={t('pricing.filters.aria')} className="flex shrink-0 flex-wrap items-center gap-2">
        <SearchField aria-label={t('pricing.filters.search')} value={query} onChange={setQuery} variant="secondary" className="min-w-0 flex-1 basis-full sm:basis-auto sm:max-w-72">
          <Label className="sr-only">{t('pricing.filters.search')}</Label>
          <SearchField.Group className="!h-8 !min-h-8"><SearchField.SearchIcon /><SearchField.Input className="!text-xs" placeholder={t('pricing.filters.search')} /><SearchField.ClearButton /></SearchField.Group>
        </SearchField>
        <PricingProviderFilter providers={providers} value={providerFilters} onChange={setProviderFilters} />
        <Select aria-label={t('pricing.filters.currency')} value={currency} variant="secondary" onChange={key => { if (key === 'USD' || key === 'CNY') setCurrency(key); }} className="min-w-0 text-xs">
          <Label className="sr-only">{t('pricing.filters.currency')}</Label>
          <Select.Trigger className="!h-8 !min-h-8 !w-fit !items-center !py-0 !text-xs"><Select.Value className="!text-xs !leading-4" /><Select.Indicator /></Select.Trigger>
          <FilterSelectPopover><ListBox aria-label={t('pricing.filters.currencyOptions')}><ListBox.Item id="USD" textValue="USD">{t('pricing.filters.usd')}<ListBox.ItemIndicator /></ListBox.Item><ListBox.Item id="CNY" textValue="CNY">{t('pricing.filters.cny')}<ListBox.ItemIndicator /></ListBox.Item></ListBox></FilterSelectPopover>
        </Select>
        <PricingSortSelect value={sort} onChange={setSort} />
        <Button aria-pressed={usedOnly} isDisabled={!usedOnly && usageStatus !== 'ready'} onPress={() => setUsedOnly(value => !value)} size="sm" variant={usedOnly ? 'secondary' : 'tertiary'} className={`!h-8 !min-h-8 shrink-0 !gap-1 !px-3 !text-xs ${usedOnly ? 'text-accent' : ''}`}>
          {usedOnly && <Check className="size-3" aria-hidden />}{t('pricing.filters.used')}
        </Button>
        <PricingMoreFilters filters={advancedFilters} onChange={setAdvancedFilters} currency={currency} exchangeRate={exchangeRate} exchangeStatus={exchangeStatus} onManualRate={setManualExchangeRate} onRefreshRate={() => { void refreshExchangeRate(); }} />
        <PricingCalculator scenario={scenario} onChange={setScenario} enabled={estimateEnabled} onEnabledChange={setEstimateEnabled} />
        {!isDemoMode() && <Button ref={editorTrigger} size="sm" variant="secondary" className="h-8 min-h-8 text-xs" onPress={() => editModel('')}>{t('admin.pricing')}</Button>}
      </div>
      {!isDemoMode() && <ManualPricingEditor model={editingModel} onClose={closeEditor} catalog={catalog?.models ?? []} currency={currency} exchangeRate={exchangeRate?.rate ?? null} />}
      {hasFilterChips && <div className="panel-arrival flex shrink-0 flex-wrap items-center gap-1" aria-label={t('pricing.filters.selected')}>
        {sessionModels?.length && <ActiveFilter label={t('usage.detail.sessionModels')} onRemove={() => clearSessionModels()}>{t('usage.detail.sessionModelsCount', { count: sessionModels.length })}</ActiveFilter>}
        {query.trim() && <ActiveFilter label={t('pricing.filters.search')} onRemove={() => { setQuery(''); setDebouncedQuery(''); }}>{t('pricing.filters.searchChip', { query: query.trim() })}</ActiveFilter>}
        {usedOnly && <ActiveFilter label={t('pricing.filters.usage')} onRemove={() => setUsedOnly(false)}>{t('pricing.filters.usedChip')}</ActiveFilter>}
        {providerFilters.map(key => <ActiveFilter key={key} label={providerName(key)} onRemove={() => setProviderFilters(providerFilters.filter(provider => provider !== key))}>{providerName(key)}</ActiveFilter>)}
        {advancedFilters.minContext > 0 && <ActiveFilter label={t('pricing.filters.context')} onRemove={() => setAdvancedFilters({ ...advancedFilters, minContext: 0 })}>{t('pricing.filters.contextChip', { value: formatContextWindow(advancedFilters.minContext, locale) })}</ActiveFilter>}
        {(advancedFilters.releasedAfter || advancedFilters.releasedBefore) && <ActiveFilter label={t('pricing.filters.release')} onRemove={() => setAdvancedFilters({ ...advancedFilters, releasedAfter: '', releasedBefore: '' })}>{t('pricing.filters.releaseChip', { start: advancedFilters.releasedAfter ? formatPricingReleaseDate(advancedFilters.releasedAfter, locale) : t('pricing.filters.unlimited'), end: advancedFilters.releasedBefore ? formatPricingReleaseDate(advancedFilters.releasedBefore, locale) : t('pricing.filters.unlimited') })}</ActiveFilter>}
        <Button className="!h-6 !min-h-6 !px-2 !text-[11px]" variant="tertiary" size="sm" onPress={clearFilters}>{t('pricing.filters.clearAll')}</Button>
      </div>}
      {catalog && !loading && <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
        <span role="status" aria-live="polite">{t('pricing.summary.count', { count: groups.length })}</span>
        <span className="inline-flex items-center gap-1">
          {t('pricing.subtitle', { currency })}
          <HelpPopover title={t('pricing.summary.dataHeading')} ariaLabel={t('pricing.summary.dataHeading')}>
            <p>{t('pricing.summary.countDetails', { visible: groups.length, total: modelGroups.length, channels: channelCount })}</p>
            <p>{t(catalog.source === 'bundled' ? 'pricing.summary.bundled' : 'pricing.summary.published')} · {t('pricing.summary.tableDate', { kind: tableDateKind, date: dateLabel })}</p>
            {catalog.priceSources?.includes('models.dev') ? <p><a className="underline underline-offset-2" href="https://models.dev" target="_blank" rel="noreferrer">{t('pricing.summary.source')}</a></p>
              : !catalog.priceSources?.length && <p>{t('pricing.provenance.unknown')}</p>}
            {catalog.priceSources?.includes('litellm') && <p><a className="underline underline-offset-2" href="https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json" target="_blank" rel="noreferrer">LiteLLM</a> · {t('pricing.provenance.secondary')}</p>}
            {catalog.checkedAt && <p>{t('pricing.provenance.checked', { date: new Date(catalog.checkedAt).toLocaleString(locale, { hour12: false }) })}</p>}
            {catalog.syncReport && <p>{t('pricing.provenance.report', catalog.syncReport)}</p>}
            {catalog.syncReport?.failedSources.length ? <p>{t('pricing.provenance.failed', { sources: catalog.syncReport.failedSources.join(' / ') })}</p> : null}
            {sort.column === 'latest' && <p>{t('pricing.summary.latestSort')}</p>}
            <p>{t('pricing.summary.providerMeaning')}</p>
            <p>{t('pricing.summary.priceMeaning', { zero: currency === 'USD' ? '$0' : '¥0', rateNote })}</p>
            <p>{t('pricing.list.subscriptionPlan')}</p>
            {sessionModels?.length && <p>{t('usage.detail.referencePrices')}</p>}
          </HelpPopover>
        </span>
        {sessionFilter.unmatched.length > 0 && <span className="inline-flex items-center gap-1">{t('usage.detail.unmatchedModels', { count: sessionFilter.unmatched.length })}<HelpPopover title={t('usage.detail.sessionModels')} showTitle><p>{t('usage.detail.unmatchedNote')}</p><ul className="space-y-1">{sessionFilter.unmatched.map(item => <li key={JSON.stringify(item)} className="break-all">{item.model} · {item.source}</li>)}</ul></HelpPopover></span>}
        {sort.column === 'usage' && (!hasUsage || usageStatus !== 'ready') && <span>{t(usageStatus === 'loading' ? hasUsageReading && hasUsage ? 'pricing.summary.usageLoading' : 'pricing.summary.usageLoadingSort' : usageStatus === 'error' ? hasUsageReading && hasUsage ? 'pricing.summary.usageError' : 'pricing.summary.usageErrorSort' : 'pricing.summary.noUsageSort')}</span>}
        {usageStatus !== 'ready' && sort.column !== 'usage' && <span>{t(usageStatus === 'error' ? 'pricing.summary.usageError' : 'pricing.summary.usageLoading')}</span>}
        {usageStatus === 'error' && <>{hasUsageReading && <span>{t('usage.activity.staleReading')}</span>}<Button size="sm" variant="secondary" onPress={() => setUsageRetry(value => value + 1)}>{t('pricing.retry')}</Button></>}
      </div>}
      {estimateEnabled && <div className="flex shrink-0 flex-wrap items-center gap-1.5 text-[11px] text-muted" aria-label={t('pricing.calculator.settings')}>
        <span><PricingScenarioSummary scenario={scenario} withPrefix /></span><Button size="sm" variant="ghost" isIconOnly aria-label={t('pricing.calculator.close')} className="!size-6 !min-h-6 !min-w-6 !p-0" onPress={() => setEstimateEnabled(false)}><Xmark className="size-3" /></Button>
      </div>}
      {currency === 'CNY' && <div className="shrink-0 text-[11px] text-muted" role="status" aria-live="polite">
        {exchangeRate ? <>$1 = ¥{formatPricingExchangeRate(exchangeRate.rate, locale)} · {exchangeRate.source === 'manual' ? t('pricing.exchange.manual') : <><a className="underline underline-offset-2" href="https://frankfurter.dev" target="_blank" rel="noreferrer">Frankfurter</a> · {formatPricingReleaseDate(exchangeRate.date ?? undefined, locale)}</>}{exchangeStatus === 'loading' ? ` · ${t('pricing.exchange.updating')}` : exchangeStatus === 'error' ? ` · ${t('pricing.exchange.updateFailed')}` : ''}</>
          : t(exchangeStatus === 'loading' ? 'pricing.exchange.loading' : 'pricing.exchange.unavailable')}
      </div>}
      {loading ? <div aria-label={t('pricing.loading')} className="min-h-0 flex-1 space-y-3 overflow-hidden">{Array.from({ length: 7 }, (_, i) => <Skeleton key={i} className="h-16 w-full rounded-xl" />)}</div>
        : error ? <div className="flex flex-1 flex-col items-center justify-center gap-4"><StatusBanner tone="error" title={t('pricing.loadError')} /><Button variant="outline" onPress={() => setRetry(value => value + 1)}>{t('pricing.retry')}</Button></div>
          : <div className="flex min-h-60 min-w-0 flex-1 flex-col gap-1.5">
            {selectedGroups.length > 0 && <div role="group" aria-label={t('pricing.compare.operations')} className="chip-arrival flex min-w-0 shrink-0 flex-wrap items-center justify-end gap-1.5 rounded-xl border border-accent/20 bg-accent-soft/30 px-2 py-1">
              <div role="status" aria-atomic="true" className="shrink-0 text-xs font-medium tabular-nums">
                <span aria-hidden="true">{selectedGroups.length} / {MAX_COMPARISON_MODELS}</span>
                <span className="sr-only">{t('pricing.compare.selectedCount', { count: selectedGroups.length, max: MAX_COMPARISON_MODELS })}</span>
              </div>
              {selectedGroups.length > 0 && <div role="group" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto p-0.5" aria-label={t('pricing.compare.selectedModels')}>
                {selectedGroups.map(group => <Button key={group.id} variant="tertiary" size="sm" className="chip-arrival pressable-control !h-6 !min-h-6 max-w-40 shrink-0 !gap-1 !px-1.5 !text-[11px]" aria-label={t('pricing.compare.remove', { name: getPricingModelName(group.model, group.displayName) })} onPress={() => setSelected(current => current.filter(id => id !== group.id))}><span className="truncate">{getPricingModelName(group.model, group.displayName)}</span><Xmark className="size-3 shrink-0" aria-hidden /></Button>)}
              </div>}
              {selectedGroups.length > 0 && <Button variant="ghost" size="sm" className="pressable-control !h-7 !min-h-7 shrink-0 !px-2 !text-xs" onPress={() => setSelected([])}>{t('pricing.compare.clear')}</Button>}
              <span id={comparisonStatusId} className="sr-only">{t('pricing.compare.hint')}</span>
              <Button size="sm" className="pressable-control !h-7 !min-h-7 shrink-0 !gap-1 !px-2 !text-xs" aria-describedby={comparisonStatusId} isDisabled={!canCompare} onPress={() => setComparisonOpen(true)}>
                <Columns2 className="size-3.5" aria-hidden />
                {canCompare ? t('pricing.compare.start') : t('pricing.compare.minimum', { count: MIN_COMPARISON_MODELS })}
              </Button>
            </div>}
            <PricingList groups={groups} sort={sort} hasUsage={hasUsage} onSortChange={setSort} currency={currency} exchangeRate={exchangeRate?.rate ?? null} query={debouncedQuery} selected={selected} onCompare={toggleComparison} onEdit={isDemoMode() ? undefined : editModel} scenario={estimateEnabled ? scenario : null} />
          </div>}
      {comparisonSource && comparisonSource.groups.length >= MIN_COMPARISON_MODELS && <PricingComparison isOpen={comparisonOpen && canCompare} groups={comparisonSource.groups} initialChannels={comparisonSource.channels} onClose={() => setComparisonOpen(false)} scenario={scenario} onScenarioChange={value => { setScenario(value); setEstimateEnabled(true); }} currency={currency} exchangeRate={exchangeRate?.rate ?? null} usageStatus={usageStatus} />}
    </section>
  );
}
