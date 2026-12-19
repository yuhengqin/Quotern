import { findQuotaCli } from './cli-runtime.js';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { quotaNodeFetch, observeQuotaResponse, observeQuotaError, recordQuotaAttempt } from './quota-fetch-state.js';
import { codexPlanLabel, mapCodexRateLimitWindows, type CodexSubscriptionSnapshot } from '../shared/codex-subscription.js';
import { createSubscriptionCache } from './subscription-cache.js';

const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const RESET_CREDITS_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits';
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function claims(token: unknown): Record<string, unknown> {
  if (typeof token !== 'string') return {};
  try { return record(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))); }
  catch { return {}; }
}
function text(value: unknown): string { return typeof value === 'string' ? value.trim() : ''; }
function creditCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function creditExpirations(value: unknown, now: number): number[] | null {
  if (!Array.isArray(value)) return null;
  const credits = new Map<string, number>();
  for (const raw of value.slice(0, 100)) {
    const item = record(raw), id = text(item.id), expiry = text(item.expires_at);
    if (!id || text(item.status).toLowerCase() !== 'available' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(expiry)) continue;
    const at = Date.parse(expiry);
    if (Number.isFinite(at) && at > now) credits.set(id, Math.min(at, credits.get(id) ?? at));
  }
  return [...credits.values()].sort((a, b) => a - b).map(at => at / 1000);
}
export function parseCodexCredentials(value: unknown) {
  const auth = record(value), tokens = record(auth.tokens);
  const info = record(claims(tokens.id_token)['https://api.openai.com/auth']);
  return {
    unsupported: auth.auth_mode === 'apikey' || (!tokens.access_token && Boolean(auth.OPENAI_API_KEY)),
    accessToken: text(tokens.access_token),
    accountId: text(tokens.account_id) || text(info.chatgpt_account_id),
    planLabel: codexPlanLabel(info.chatgpt_plan_type),
    expiresAt: typeof claims(tokens.access_token).exp === 'number' ? Number(claims(tokens.access_token).exp) * 1000 : null,
  };
}
export function mapCodexUsage(value: unknown) {
  const data = record(value), limits = record(data.rate_limit);
  const window = (value: unknown) => {
    const raw = record(value);
    return { usedPercent: raw.used_percent, resetsAt: raw.reset_at, windowDurationMins: Number(raw.limit_window_seconds) / 60 };
  };
  const credits = record(data.rate_limit_reset_credits).available_count;
  return { planLabel: codexPlanLabel(data.plan_type), windows: codexQuotaWindows(value),
    resetCredits: creditCount(credits),
    ...mapCodexRateLimitWindows({ primary: window(limits.primary_window), secondary: window(limits.secondary_window) }) };
}
function unavailable(status: CodexSubscriptionSnapshot['status'], message: string, hasAccount = false, planLabel: string | null = null): CodexSubscriptionSnapshot {
  return { status, message, hasAccount, planLabel, fiveHour: null, weekly: null, fetchedAt: null, stale: false };
}
function logCodexRequestError(error: unknown): void {
  const details = record(error);
  const rawType = text(details.name);
  const type = ['Error', 'TypeError', 'SyntaxError', 'AbortError', 'TimeoutError'].includes(rawType) ? rawType : 'Error';
  const chromiumCode = text(details.message).match(/\bnet::(ERR_[A-Z0-9_]{2,64})\b/)?.[1];
  const rawCode = text(details.code) || text(record(details.cause).code);
  const code = chromiumCode ?? (/^(?:ERR_[A-Z0-9_]{2,64}|E[A-Z][A-Z0-9_]{1,63})$/.test(rawCode) ? rawCode : 'UNKNOWN');
  console.warn('[quotern] Codex quota request failed', { type, code });
}
export function createCodexSubscriptionReader(deps: {
  installed?: () => Promise<boolean>;
  readAuth: () => Promise<string>; fetch: (url: string, init: RequestInit) => Promise<Response>; now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  const cache = createSubscriptionCache<CodexSubscriptionSnapshot>(now);
  let detailBackoff: { account: string; until: number } | undefined;
  return async (options: { forceRefresh?: boolean } = {}): Promise<CodexSubscriptionSnapshot> => {
    let raw: string;
    try { raw = await deps.readAuth(); }
    catch (error) {
      const denied = (error as NodeJS.ErrnoException).code !== 'ENOENT';
      if (!denied && deps.installed && !await deps.installed()) {
        recordQuotaAttempt({ stage: 'credentials', outcome: 'failure', code: 'NOT_INSTALLED' });
        return cache('not-installed', async () => unavailable('not-installed', '未检测到本机 Codex'));
      }
      recordQuotaAttempt({ stage: 'credentials', outcome: 'failure', code: denied ? 'ACCESS_DENIED' : 'NOT_SIGNED_IN' });
      return cache('missing', async () => unavailable(denied ? 'access-denied' : 'not-signed-in', denied ? '无法读取 Codex 登录信息，请检查文件权限' : '请先使用 ChatGPT 账号登录 Codex', denied));
    }
    const key = createHash('sha256').update(raw).digest('hex');
    const snapshot = await cache(key, async () => {
      let auth: unknown;
      try { auth = JSON.parse(raw); } catch {
        recordQuotaAttempt({ stage: 'credentials', outcome: 'failure', code: 'INVALID_CREDENTIALS' });
        return unavailable('access-denied', 'Codex 登录信息损坏，请重新登录', true);
      }
      const credentials = parseCodexCredentials(auth);
      const authCode = credentials.unsupported ? 'UNSUPPORTED_AUTH' : !credentials.accessToken ? 'NOT_SIGNED_IN' : credentials.expiresAt !== null && credentials.expiresAt <= now() ? 'AUTH_EXPIRED' : !credentials.accountId ? 'INVALID_CREDENTIALS' : null;
      recordQuotaAttempt({ stage: 'credentials', outcome: authCode ? 'failure' : 'success', code: authCode });
      const annotate = <T extends object>(snapshot: T, at: number | null) => markQuotaEvidence(markQuotaIdentity(snapshot, credentials.accountId || null),
        { source: 'native', observer: 'Codex 官方查询', observedAt: at, identityVerified: Boolean(credentials.accountId) }, { service: 'openai', accountId: credentials.accountId });
      const fail = (status: CodexSubscriptionSnapshot['status'], message: string) => annotate(unavailable(status, message, true, credentials.planLabel), null);
      if (credentials.unsupported) return unavailable('unsupported-account', '当前 Codex 使用 API key，无法读取订阅额度');
      if (!credentials.accessToken) return unavailable('not-signed-in', '请先使用 ChatGPT 账号登录 Codex');
      if (credentials.expiresAt !== null && credentials.expiresAt <= now()) return fail('expired', 'Codex 登录已过期，请重新登录');
      if (!credentials.accountId) return fail('access-denied', 'Codex 登录信息缺少账号标识，请重新登录');
      try {
        const request: RequestInit = {
          headers: { Authorization: `Bearer ${credentials.accessToken}`, 'ChatGPT-Account-Id': credentials.accountId, Accept: 'application/json' },
          redirect: 'error', credentials: 'omit', cache: 'no-store',
        };
        const response = await deps.fetch(USAGE_URL, { ...request, signal: AbortSignal.timeout(20_000) });
        observeQuotaResponse(response);
        if (response.status === 401) return fail('expired', 'Codex 登录已过期，请重新登录');
        if (response.status === 403) return fail('access-denied', 'Codex 额度访问受限，请检查账号权限');
        if (response.status === 429) {
          const retry = response.headers.get('retry-after');
          const seconds = retry && /^\d+$/.test(retry) ? Number(retry) : retry ? (Date.parse(retry) - now()) / 1000 : 120;
          return annotate({ ...fail('unavailable', 'Codex 额度请求过于频繁，请稍后重试'), retryAfterSeconds: Math.max(1, Math.min(3600, Number.isFinite(seconds) ? seconds : 120)) }, null);
        }
        if (!response.ok) return fail('unavailable', '暂时无法读取 Codex 额度');
        const data: unknown = await response.json();
        const windows = mapCodexUsage(data);
        if (!windows.windows.length) {
          recordQuotaAttempt({ stage: 'parse', outcome: 'failure', code: 'INVALID_RESPONSE' });
          return fail('unavailable', 'Codex 暂未返回可用额度');
        }
        const fetchedAt = Math.floor(now() / 1000);
        let resetCredits = windows.resetCredits;
        let resetCreditExpirations = creditExpirations(record(record(data).rate_limit_reset_credits).credits, now());
        if (resetCredits !== null && resetCredits > 0 && resetCreditExpirations === null && (detailBackoff?.account !== credentials.accountId || now() >= detailBackoff.until)) {
          const backoff = (seconds: number) => { detailBackoff = { account: credentials.accountId, until: now() + seconds * 1000 }; };
          try {
            const detail = await deps.fetch(RESET_CREDITS_URL, { ...request, signal: AbortSignal.timeout(3000) });
            if (detail.ok) {
              const body = record(await detail.json());
              resetCredits = creditCount(body.available_count) ?? resetCredits;
              resetCreditExpirations = creditExpirations(body.credits, now());
              if (resetCreditExpirations === null) backoff(300);
            } else if (detail.status === 429) {
              const retry = detail.headers.get('retry-after');
              const seconds = retry && /^\d+$/.test(retry) ? Number(retry) : retry ? (Date.parse(retry) - now()) / 1000 : 300;
              backoff(Math.min(3600, Math.max(1, Number.isFinite(seconds) ? seconds : 300)));
            } else backoff(detail.status === 404 || detail.status === 403 ? 900 : 300);
          } catch { backoff(300); }
        }
        return annotate({ status: 'ready' as const, hasAccount: true, ...windows, resetCredits, resetCreditExpirations: resetCredits === 0 ? [] : resetCreditExpirations,
          planLabel: windows.planLabel ?? credentials.planLabel, fetchedAt, stale: false, message: null }, fetchedAt);
      } catch (error) {
        observeQuotaError(error);
        logCodexRequestError(error);
        return fail('unavailable', '网络异常或读取超时，暂时无法读取 Codex 额度');
      }
    }, options.forceRefresh);
    if (!snapshot.hasAccount) return snapshot;
    try {
      if (await deps.readAuth() === raw) return snapshot;
      return unavailable('unavailable', 'Codex 登录信息已变化，请刷新额度');
    } catch (error) {
      cache.clear();
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? unavailable('not-signed-in', '请先使用 ChatGPT 账号登录 Codex')
        : unavailable('access-denied', '无法核实 Codex 当前账号，请检查文件权限');
    }
  };
}
function authPath(): string {
  const configured = process.env.CODEX_HOME?.trim();
  const home = configured === '~' ? homedir() : configured?.startsWith('~/') ? path.join(homedir(), configured.slice(2)) : configured;
  return path.join(home ? path.resolve(home) : path.join(homedir(), '.codex'), 'auth.json');
}
/** Read subscription usage with local credentials; never rotate or persist tokens. */
export function createDefaultCodexSubscriptionReader(fetchImpl: (url: string, init: RequestInit) => Promise<Response> = quotaNodeFetch, directory?: string) {
  return createCodexSubscriptionReader({ installed: async () => Boolean(directory || process.env.CODEX_HOME || await findQuotaCli('codex')), readAuth: () => readFile(directory ? path.join(directory, 'auth.json') : authPath(), 'utf8'), fetch: fetchImpl });
}
export const readCodexSubscription = createDefaultCodexSubscriptionReader();
import { codexQuotaWindows } from '../shared/quota-provider-windows.js';
import { markQuotaIdentity, markQuotaEvidence } from './quota-identity.js';
