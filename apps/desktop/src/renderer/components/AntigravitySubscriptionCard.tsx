import { useQuotaState } from '../hooks/useQuotaState';
import { QuotaUsageCard } from './QuotaUsageCard';

export function AntigravitySubscriptionCard() {
  const { state, save } = useQuotaState();
  const provider = state?.providers.find(item => item.id === 'antigravity');
  if (!state || !provider) return null;
  return <QuotaUsageCard provider={provider} preferences={state.preferences} onSave={save} />;
}
