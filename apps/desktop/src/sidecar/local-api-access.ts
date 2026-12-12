const trayReads = new Set([
  '/functions/tud-quota',
  '/functions/tud-usage-summary',
  '/functions/tud-account-usage-summary',
  '/functions/tud-usage-dataset',
  '/functions/tud-usage-daily',
  '/functions/tud-usage-hourly',
  '/functions/tud-usage-model-breakdown',
  '/functions/tud-usage-trend',
  '/functions/tud-usage-report',
  '/functions/tud-pricing',
  '/functions/tud-sync-status',
  '/functions/tud-agent-activity',
  '/functions/tud-agent/activity',
  '/functions/tud-session-detail',
]);
const pricingAdmin = new Set([
  '/functions/tud-local-admin/pricing',
  '/functions/tud-local-admin/pricing/recalculation',
]);

export function allowsLocalApiRequest(window: string, pathname: string, method: string): boolean {
  if (window === 'main') return true;
  if (window === 'tray' && pathname === '/functions/tud-ensure-local-range' && method === 'POST') return true;
  if (window.startsWith('reference-pricing-') && pricingAdmin.has(pathname)) {
    return method === 'GET' || method === 'POST';
  }
  // The combined response includes sync diagnostics, unlike other usage reads.
  const reference = window.startsWith('reference-') && pathname !== '/functions/tud-usage-dataset' &&
    /^\/functions\/tud-(pricing|usage-[a-z-]+|session-(list|detail|directory|activity|actions))$/.test(pathname);
  if (reference && pathname === '/functions/tud-session-actions' && method === 'POST') return true;
  return method === 'GET' && (reference || (window === 'tray' && trayReads.has(pathname)));
}
