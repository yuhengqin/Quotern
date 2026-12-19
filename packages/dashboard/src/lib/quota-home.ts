import type { QuotaProviderState } from 'quotern-core/quota/shared/quota';
import { distinctQuotaAllowances, isQuotaStatusOnly } from 'quotern-core/quota/shared/quota-presentation';

export function quotaCards(providers: QuotaProviderState[]) {
  const allowances = distinctQuotaAllowances(providers.filter(provider => !isQuotaStatusOnly(provider)));
  return [...allowances, ...providers.filter(isQuotaStatusOnly)];
}

/** An available connection method or a completed probe alone says nothing about local use. */
export function primaryQuotaIds(providers: QuotaProviderState[], previous: ReadonlySet<string>): Set<string> {
  const ids = new Set<string>();
  for (const provider of providers) {
    const { id, status, diagnostic } = provider;
    if (!isQuotaStatusOnly(provider) || provider.profileLabel || provider.access?.connected ||
        provider.hasAccount || provider.provenance?.identityVerified || provider.planLabel ||
        ['ready', 'custom-provider', 'expired', 'access-denied', 'unsupported-account', 'unsupported-plan'].includes(status)) {
      ids.add(id);
      continue;
    }
    if (status === 'not-installed' || status === 'authorization-required') continue;
    // Preserve the row, never an earlier account's data. Disconnecting a session key clears it.
    const credentialsRead = diagnostic?.attempts.some(attempt => attempt.stage === 'credentials' && attempt.outcome === 'success');
    if (previous.has(id) || credentialsRead || diagnostic?.code === 'INVALID_CREDENTIALS' || diagnostic?.code === 'MISSING_PROJECT') {
      ids.add(id);
    }
  }
  return ids;
}
