import { AsyncLocalStorage } from 'node:async_hooks';
import type { QuotaDiagnosticAttempt, QuotaDiagnosticCode } from '../shared/quota-diagnostic.js';
import { invalidateSystemProxyCache, proxyAwareFetch } from './system-proxy.js';

export { invalidateSystemProxyCache, proxyAwareFetch };

interface Capture { retryAfter: number | null; attempts: QuotaDiagnosticAttempt[]; responses: WeakSet<Response> }
const context = new AsyncLocalStorage<Capture>();
const metadata = new WeakMap<object, Capture>();

export const quotaNodeFetch: typeof fetch = async (input, init) => {
  try {
    const response = await proxyAwareFetch(input, init);
    observeQuotaResponse(response);
    return response;
  } catch (error) { observeQuotaError(error); throw error; }
};
export async function captureQuotaRead<T>(read: () => Promise<T>): Promise<T> {
  const state = context.getStore() ?? { retryAfter: null, attempts: [], responses: new WeakSet<Response>() };
  const result = await context.run(state, read);
  if (result && typeof result === 'object') metadata.set(result, state);
  return result;
}
export function recordQuotaAttempt(attempt: QuotaDiagnosticAttempt): void {
  const state = context.getStore();
  if (state && state.attempts.length < 24) state.attempts.push(attempt);
}
export function observeQuotaError(error: unknown): void {
  const name = (error as { name?: unknown } | null)?.name;
  recordQuotaAttempt({ stage: name === 'SyntaxError' ? 'parse' : 'http', outcome: 'failure',
    code: name === 'SyntaxError' ? 'INVALID_RESPONSE' : name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR' });
}
export function observeQuotaResponse(response: Response): void {
  const state = context.getStore();
  if (!state || state.responses.has(response)) return;
  state.responses.add(response);
  const code: QuotaDiagnosticCode | null = response.ok ? null : response.status === 401 ? 'AUTH_EXPIRED' : response.status === 403 ? 'ACCESS_DENIED' : response.status === 429 ? 'RATE_LIMITED' : 'HTTP_ERROR';
  recordQuotaAttempt({ stage: 'http', outcome: response.ok ? 'success' : 'failure', code, httpStatus: response.status });
  if (![408, 429, 500, 502, 503, 504].includes(response.status)) return;
  const raw = response.headers.get('retry-after');
  if (!raw) return;
  const parsed = /^\d+$/.test(raw) ? Number(raw) : (Date.parse(raw) - Date.now()) / 1000;
  if (!Number.isFinite(parsed)) return;
  state.retryAfter = Math.max(state.retryAfter ?? 0, Math.max(1, Math.min(3600, parsed)));
}
export function quotaReadRetryAfter(value: unknown): number | null {
  return value && typeof value === 'object' ? metadata.get(value)?.retryAfter ?? null : null;
}
export function quotaReadAttempts(value: unknown): QuotaDiagnosticAttempt[] {
  return value && typeof value === 'object' ? structuredClone(metadata.get(value)?.attempts ?? []) : [];
}
