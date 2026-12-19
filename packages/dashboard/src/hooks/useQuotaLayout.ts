import { useLayoutEffect, useRef, useState } from 'react';
import type { QuotaPreferences, QuotaPreferencePatch, QuotaProviderState } from 'quotern-core/quota/shared/quota';
import { useTranslation } from 'quotern-i18n/react';
import { useOptionalAppToastQueue } from '../components/AppToastContext';
import { mergeQuotaOrder, moveQuotaProvider, orderQuotaProviders, type QuotaDropTarget } from '../lib/quota-layout';
import { primaryQuotaIds } from '../lib/quota-home';

export function useQuotaLayout(providers: QuotaProviderState[], preferences: QuotaPreferences | undefined, onSave: (patch: QuotaPreferencePatch) => Promise<unknown>, summaryOnly = false) {
  const { t } = useTranslation();
  const toastQueue = useOptionalAppToastQueue();
  const [draft, setDraft] = useState<{ order: string[]; compact: boolean } | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(false), [announcement, setAnnouncement] = useState('');
  const [dropTarget, setDropTarget] = useState<QuotaDropTarget | null>(null);
  const busyRef = useRef(false), dragOwner = useRef<string | null>(null);
  const rootRef = useRef<HTMLElement>(null), triggerRef = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(false);
  const previous = useRef(new Set<string>());
  const primary = summaryOnly ? null : primaryQuotaIds(providers, previous.current);
  useLayoutEffect(() => { if (primary) previous.current = primary; }, [primary]);
  const scope = draft && !expanded && primary ? providers.filter(provider => primary.has(provider.id)) : providers;
  const ordered = orderQuotaProviders(scope, draft?.order ?? preferences?.providerOrder);
  const restoreFocus = () => requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
  const focusItem = (id: string) => requestAnimationFrame(() => requestAnimationFrame(() => {
    const item = [...(rootRef.current?.querySelectorAll<HTMLElement>('[data-quota-layout-item]') ?? [])].find(element => element.dataset.quotaLayoutItem === id);
    item?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    item?.querySelector<HTMLButtonElement>('[data-quota-drag-handle]')?.focus({ preventScroll: true });
  }));
  const cancel = () => { if (busyRef.current || dragOwner.current) return; setDraft(null); setError(false); restoreFocus(); };
  const move = (id: string, target: string, placement: 'before' | 'after') => {
    if (!draft || busyRef.current) return;
    const ids = ordered.map(provider => provider.id), next = moveQuotaProvider(ids, id, target, placement);
    if (next.every((value, index) => value === ids[index])) return;
    setDraft(current => current && ({ ...current, order: mergeQuotaOrder(current.order, next) }));
    setAnnouncement(t('quota.moved', { name: providers.find(provider => provider.id === id)?.label ?? id, position: next.indexOf(id) + 1, count: next.length }));
  };
  const finish = async () => {
    if (!draft || busyRef.current || dragOwner.current) return;
    busyRef.current = true; setBusy(true); setError(false);
    try {
      const fullOrder = [...draft.order, ...(preferences?.providerOrder ?? []).filter(id => !draft.order.includes(id))];
      await onSave({ providerOrder: mergeQuotaOrder(fullOrder, ordered.map(provider => provider.id)), compact: draft.compact });
      setDraft(null);
      setAnnouncement(t('quota.layoutSaved'));
      toastQueue?.add({ title: t('quota.layoutSaved'), variant: 'success' }, { timeout: 2200 });
      restoreFocus();
    } catch { setError(true); }
    finally { busyRef.current = false; setBusy(false); }
  };
  return {
    editing: draft !== null, busy, error, announcement, ordered, dropTarget, setDropTarget, dragOwner, rootRef, triggerRef,
    primary, expanded, setExpanded,
    compact: draft?.compact ?? preferences?.compact ?? false,
    start: () => {
      const visible = ordered.filter(provider => expanded || !primary || primary.has(provider.id));
      setError(false); setDraft({ order: mergeQuotaOrder(preferences?.providerOrder ?? [], visible.map(provider => provider.id)), compact: preferences?.compact ?? false });
      requestAnimationFrame(() => rootRef.current?.querySelector<HTMLButtonElement>('[data-quota-drag-handle]')?.focus({ preventScroll: true }));
    },
    setCompact: (compact: boolean) => { if (!busyRef.current) setDraft(current => current && ({ ...current, compact })); },
    cancel, finish, move, focusItem,
  };
}

export type QuotaLayoutEditor = ReturnType<typeof useQuotaLayout>;
