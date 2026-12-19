import { useEffect, useState } from 'react';
import { useTranslation } from 'quotern-i18n/react';
import { QuotaUsageCard } from './QuotaUsageCard';
import { QuotaProfilesManager } from './QuotaProfilesManager';
import { BillingPanel } from '../../../../../packages/dashboard/src/components/BillingPanel';
import { AgentActivityButton } from '../../../../../packages/dashboard/src/components/AgentActivityPanel';
import { useQuotaState } from '../hooks/useQuotaState';
import { distinctQuotaAllowances, isQuotaStatusOnly, resolveQuotaNavigation } from 'quotern-core/quota/shared/quota-presentation';
import { useQuotaNavigation } from '../hooks/useQuotaNavigation';
import { QuotaLayoutControl, QuotaLayoutCards } from '../../../../../packages/dashboard/src/components/QuotaLayoutControl';
import { useQuotaLayout } from '../../../../../packages/dashboard/src/hooks/useQuotaLayout';

interface SubscriptionUsageGridProps {
  className?: string;
  summaryOnly?: boolean;
  cardsHidden?: boolean;
}

/** Shared subscription allowance cards used by the desktop dashboard and tray. */
export function SubscriptionUsageGrid({ className = '', summaryOnly = false, cardsHidden = false }: SubscriptionUsageGridProps) {
  const { t } = useTranslation();
  const { state, error, save } = useQuotaState();
  const request = useQuotaNavigation();
  const [handledId, setHandledId] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const visible = state?.providers.filter(provider => provider.access || provider.hasAccount || provider.profileLabel || provider.windows.length || provider.details.length || provider.planLabel || provider.fetchedAt || ['expired', 'access-denied', 'custom-provider', 'unsupported-account', 'unsupported-plan'].includes(provider.status)) ?? [];
  const allowances = distinctQuotaAllowances(visible.filter(provider => !isQuotaStatusOnly(provider)));
  const statuses = visible.filter(isQuotaStatusOnly);
  const editor = useQuotaLayout([...allowances, ...statuses], state?.preferences, save);
  const target = request ? resolveQuotaNavigation(request, [...allowances, ...statuses]) : null;
  const navigation = request ? { ...request, handled: handledId === request.requestId } : undefined;
  const handled = (id: string) => { setHandledId(id); void window.tud.acknowledgeQuotaNavigation?.(id).catch(() => {}); };
  useEffect(() => {
    if (!request || !state) return;
    setMissing(!target);
    if (!target && handledId !== request.requestId) handled(request.requestId);
  }, [request, state, handledId, target]);
  if (!state) return error && !cardsHidden ? <p role="status" className="text-xs text-muted">{t(error)}</p> : null;
  const sectionHidden = cardsHidden && !missing;

  return (
    <section
      ref={editor.rootRef}
      aria-label={t('usage.quota.gridAria')}
      className={`grid items-stretch empty:hidden ${sectionHidden ? 'hidden' : className}`.trim()}
    >
      {!summaryOnly && !cardsHidden && <div className="col-span-full -mb-1 flex flex-wrap items-center justify-end gap-2"><QuotaLayoutControl editor={editor} />{!editor.editing && <><AgentActivityButton /><BillingPanel /><QuotaProfilesManager preferences={state.preferences} providers={state.providers} onSave={save} /></>}</div>}
      {missing && <p role="status" className="col-span-full text-xs text-warning">{t('island.quota.navigationUnavailable')}</p>}
      <div className={cardsHidden ? 'hidden' : 'contents'}>
        <QuotaLayoutCards editor={editor}>{(provider, controls, statusRow) => <QuotaUsageCard provider={provider} preferences={{ ...state.preferences, compact: editor.compact }} layoutControls={controls} statusRow={statusRow} onSave={save} summaryOnly={summaryOnly} navigation={target?.id === provider.id ? navigation : undefined} onNavigationHandled={handled} />}</QuotaLayoutCards>
        {((error && !editor.error) || state.notice) && <p role="status" className="col-span-full text-xs text-warning">{error ? t(error) : t('usage.quota.noticeGeneric')}</p>}
      </div>
    </section>
  );
}
