import { hasDesktopApp } from './cli-runtime.js';
import { quotaNodeFetch } from './quota-fetch-state.js';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { queryDbJson } from '../../parsers/sqlite.js';
import { copyQuotaIdentity, markQuotaIdentity } from './quota-identity.js';
import {
  isCursorWeeklyIncludedUsage,
  mapCursorGrokBotUsage,
  mapCursorPeriodUsage,
  mapCursorUsageSummary,
  type CursorSubscriptionSnapshot,
} from '../shared/cursor-subscription.js';
import {
  CursorSafeStorageError,
  unwrapCursorAccessToken,
  type CursorSafeStorageOptions,
} from './cursor-safe-storage.js';

const REQUEST_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 60_000;
const ACCESS_TOKEN_KEY = 'cursorAuth/accessToken';
const OFFICIAL_CURSOR_ORIGINS = new Set(['https://cursor.com', 'https://www.cursor.com']);

export function resolveOfficialCursorBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.CURSOR_WEB_BASE_URL?.trim();
  if (!raw) return 'https://cursor.com';
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol !== 'https:'
      || !OFFICIAL_CURSOR_ORIGINS.has(parsed.origin)
      || parsed.username
      || parsed.password
      || (parsed.pathname !== '/' && parsed.pathname !== '')
      || parsed.search
      || parsed.hash
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

interface CursorCredentials {
  token: string;
  userId: string;
  rawTokenHash?: string;
}

export type CursorSubscriptionReadOptions = {
  forceRefresh?: boolean;
  fetch?: typeof fetch;
} & Pick<
  CursorSafeStorageOptions,
  | 'decryptString'
  | 'readKeychainPassword'
  | 'readWindowsOsCryptKey'
  | 'readLinuxPassword'
  | 'localStatePath'
  | 'platform'
>;

class CursorCredentialError extends Error {
  constructor(
    readonly kind: 'not-installed' | 'not-signed-in' | 'unavailable',
    readonly detail?: string,
    readonly rawTokenHash?: string | null,
  ) {
    super(detail ?? kind);
  }
}

let lastSuccess: { key: string; tokenHash: string; snapshot: CursorSubscriptionSnapshot } | null = null;
let lastCredentialKey: string | null = null;
let lastTokenHash: string | null = null;
let lastRawTokenHash: string | null = null;
let cacheGeneration = 0;
let credentialReadSeq = 0;
let latestObservedOrder = 0;
let latestNegativeSnapshot: CursorSubscriptionSnapshot | null = null;
let requestInFlight: { key: string; tokenHash: string; promise: Promise<CursorSubscriptionSnapshot> } | null = null;
let credentialOptions: CursorSubscriptionReadOptions = {};

function clearCursorCache(negativeSnapshot: CursorSubscriptionSnapshot | null = null): void {
  lastSuccess = null;
  lastCredentialKey = null;
  lastTokenHash = null;
  lastRawTokenHash = null;
  requestInFlight = null;
  cacheGeneration += 1;
  latestNegativeSnapshot = negativeSnapshot;
}

function cursorTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function expandHome(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(homedir(), value.slice(2));
  }
  return value;
}

function cursorStateDatabasePath(): string {
  const explicit = process.env.CURSOR_STATE_DB_PATH?.trim();
  if (explicit) return expandHome(explicit);
  if (process.platform === 'darwin') {
    return path.join(homedir(), 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA?.trim() || path.join(homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  }
  const xdg = process.env.XDG_CONFIG_HOME?.trim() || path.join(homedir(), '.config');
  return path.join(expandHome(xdg), 'Cursor', 'User', 'globalStorage', 'state.vscdb');
}

function cursorCliConfigFile(): string {
  return path.join(homedir(), '.cursor', 'cli-config.json');
}

function unavailable(
  status: Exclude<CursorSubscriptionSnapshot['status'], 'ready'>,
  message: string,
  hasAccount = false,
): CursorSubscriptionSnapshot {
  return {
    status,
    ...(hasAccount ? { hasAccount: true } : {}),
    planLabel: null,
    cursorModels: null,
    otherModels: null,
    plan: null,
    fetchedAt: null,
    stale: false,
    message,
  };
}

function staleFallback(expectedKey: string, message: string, hasAccount = false): CursorSubscriptionSnapshot {
  if (!lastSuccess || lastSuccess.key !== expectedKey) return unavailable('temporarily-unavailable', message, hasAccount);
  return copyQuotaIdentity(lastSuccess.snapshot, { ...lastSuccess.snapshot, stale: true, message });
}

function cursorCredentialKey(credentials: CursorCredentials, baseUrl: string): string {
  const tokenFingerprint = extractCursorUserId(credentials.token)
    ? 'sub'
    : createHash('sha256').update(credentials.token).digest('hex');
  return `${baseUrl}|${credentials.userId}|${tokenFingerprint}`;
}

/** Extract the provider account subject without exposing any other JWT claims. */
export function extractCursorUserId(token: string): string | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { sub?: unknown };
    if (typeof payload.sub !== 'string' || !payload.sub.trim()) return null;
    const subject = payload.sub.trim();
    const native = subject.match(/\|(user_[A-Za-z0-9_]+)$/);
    if (native) return native[1]!;
    return subject;
  } catch {
    return null;
  }
}

async function readCursorCliUserId(): Promise<string | null> {
  try {
    const document = JSON.parse(await readFile(cursorCliConfigFile(), 'utf8')) as {
      authInfo?: { authId?: unknown };
    };
    return typeof document.authInfo?.authId === 'string' && document.authInfo.authId.trim()
      ? document.authInfo.authId.trim()
      : null;
  } catch {
    return null;
  }
}

/** Cursor's dashboard expects its local JWT wrapped in this browser session cookie. */
export function buildCursorSessionCookie(userId: string, token: string): string {
  return `WorkosCursorSessionToken=${userId}%3A%3A${token}`;
}

async function readCursorCredentials(
  options: CursorSubscriptionReadOptions = {},
): Promise<CursorCredentials> {
  const dbPath = cursorStateDatabasePath();
  if (!existsSync(dbPath)) {
    const installed = !process.env.CURSOR_STATE_DB_PATH && await hasDesktopApp('Cursor');
    throw new CursorCredentialError(installed ? 'not-signed-in' : 'not-installed');
  }

  let rawToken: string | null = null;
  try {
    const row = queryDbJson(dbPath, `SELECT value FROM ItemTable WHERE key = '${ACCESS_TOKEN_KEY}' LIMIT 1`, { readOnly: true, timeout: 5000, maxBuffer: 1024 * 1024 })[0];
    rawToken = typeof row?.value === 'string' && row.value.trim() ? row.value.trim() : null;
  } catch {
    throw new CursorCredentialError('unavailable', undefined, null);
  }
  if (!rawToken) throw new CursorCredentialError('not-signed-in');

  const rawTokenHash = createHash('sha256').update(dbPath).update('\0').update(rawToken).digest('hex');
  let token: string;
  try {
    const allowKeychainPrompt = options.forceRefresh === true;
    token = await unwrapCursorAccessToken(rawToken, {
      platform: options.platform,
      decryptString: options.decryptString,
      readKeychainPassword: options.readKeychainPassword,
      readWindowsOsCryptKey: options.readWindowsOsCryptKey,
      readLinuxPassword: options.readLinuxPassword,
      localStatePath: options.localStatePath,
      allowKeychainPrompt,
      forceKeychainRefresh: options.forceRefresh === true,
    });
  } catch (error) {
    if (error instanceof CursorSafeStorageError) {
      if (
        error.kind === 'keychain-required'
        || error.kind === 'keychain-denied'
        || error.kind === 'decrypt-failed'
        || error.kind === 'unsupported-platform'
      ) {
        throw new CursorCredentialError('unavailable', error.message, rawTokenHash);
      }
      throw new CursorCredentialError('not-signed-in', error.message);
    }
    throw new CursorCredentialError('unavailable', '暂时无法读取 Cursor 登录信息', rawTokenHash);
  }

  // JWT subject first. cli-config.json can hold a different Cursor CLI account;
  // pairing that id with the desktop access token is a persistent 401.
  const userId = extractCursorUserId(token) ?? await readCursorCliUserId();
  if (!userId) throw new CursorCredentialError('not-signed-in');
  return { token, userId, rawTokenHash };
}

async function maybeApplyWeeklyPlanUsage(
  mapped: ReturnType<typeof mapCursorUsageSummary>,
  baseUrl: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<ReturnType<typeof mapCursorUsageSummary> | 'access-denied' | 'expired'> {
  const planInfoResponse = await fetchImpl(`${baseUrl}/api/dashboard/get-plan-info`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: '{}',
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (planInfoResponse.status === 401 || planInfoResponse.status === 403) {
    return planInfoResponse.status === 403 ? 'access-denied' : 'expired';
  }
  if (!planInfoResponse.ok) {
    throw new Error(`Cursor plan info API returned ${planInfoResponse.status}`);
  }
  const planInfo = await planInfoResponse.json();
  if (!isCursorWeeklyIncludedUsage(planInfo)) return mapped;

  const periodResponse = await fetchImpl(`${baseUrl}/api/dashboard/get-current-period-usage`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: '{}',
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (periodResponse.status === 401 || periodResponse.status === 403) {
    return periodResponse.status === 403 ? 'access-denied' : 'expired';
  }
  if (!periodResponse.ok) {
    throw new Error(`Cursor period usage API returned ${periodResponse.status}`);
  }
  const weekly = mapCursorPeriodUsage(await periodResponse.json());
  if (!weekly) {
    throw new Error('Cursor weekly usage response contained no supported quota');
  }
  // Weekly Premium (and similar) expose a single period window; Auto/API pools
  // on usage-summary stay at 0% and would mislead the card.
  return {
    planLabel: mapped.planLabel,
    cursorModels: null,
    otherModels: null,
    plan: weekly,
  };
}

export async function fetchCursorSubscription(
  credentials: CursorCredentials,
  fetchImpl: typeof fetch = quotaNodeFetch,
): Promise<CursorSubscriptionSnapshot> {
  const baseUrl = resolveOfficialCursorBaseUrl();
  if (!baseUrl) {
    throw new Error('Unsupported Cursor origin');
  }
  const headers = {
    Accept: '*/*',
    Cookie: buildCursorSessionCookie(credentials.userId, credentials.token),
    Origin: baseUrl,
    Referer: `${baseUrl}/dashboard?tab=usage`,
    'User-Agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  };
  const [response, grokBot] = await Promise.all([
    fetchImpl(`${baseUrl}/api/usage-summary`, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }),
    // Optional same-account pool. Failure never invalidates the main usage reading.
    fetchImpl(`${baseUrl}/api/dashboard/get-sand-usage-status`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: '{}',
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    })
      .then(async (result) => result.ok ? mapCursorGrokBotUsage(await result.json()) : null)
      .catch(() => null),
  ]);
  if (response.status === 401 || response.status === 403) {
    return response.status === 403 ? unavailable('access-denied', '当前账号无权查询 Cursor 额度') : unavailable('expired', 'Cursor 登录已失效，请重新登录');
  }
  if (!response.ok) throw new Error(`Cursor usage API returned ${response.status}`);
  const rawMapped = mapCursorUsageSummary(await response.json());
  const resolved = await maybeApplyWeeklyPlanUsage(rawMapped, baseUrl, headers, fetchImpl);
  if (typeof resolved === 'string') {
    return unavailable(resolved, resolved === 'expired' ? 'Cursor 登录已失效，请重新登录' : '当前账号无权查询 Cursor 额度', true);
  }
  const mapped = resolved;
  if (!mapped.cursorModels && !mapped.otherModels && !mapped.plan && !grokBot) {
    throw new Error('Cursor usage response contained no supported quota');
  }
  return {
    status: 'ready',
    hasAccount: true,
    ...mapped,
    ...(grokBot ? { grokBot } : {}),
    fetchedAt: Math.floor(Date.now() / 1_000),
    stale: false,
    message: null,
  };
}

async function verifyDiskCredentials(
  options: CursorSubscriptionReadOptions,
  expectedKey: string,
  expectedTokenHash: string,
  generation: number,
  baseUrl: string,
): Promise<{ ok: true } | { ok: false; snapshot: CursorSubscriptionSnapshot }> {
  const invalidatedSnapshot = (): CursorSubscriptionSnapshot => (
    lastCredentialKey === null
      ? (latestNegativeSnapshot ?? unavailable('not-signed-in', '请先登录 Cursor'))
      : unavailable('temporarily-unavailable', 'Cursor 账号已切换，请刷新额度')
  );
  if (generation !== cacheGeneration || expectedKey !== lastCredentialKey) {
    return { ok: false, snapshot: invalidatedSnapshot() };
  }
  if (lastTokenHash !== null && expectedTokenHash !== lastTokenHash) {
    return { ok: false, snapshot: unavailable('temporarily-unavailable', 'Cursor 登录令牌已更新，请刷新额度', true) };
  }
  try {
    const currentCredentials = await readCursorCredentials(options);
    if (generation !== cacheGeneration || expectedKey !== lastCredentialKey) {
      return { ok: false, snapshot: invalidatedSnapshot() };
    }
    const currentKey = cursorCredentialKey(currentCredentials, baseUrl);
    if (currentKey !== expectedKey) {
      clearCursorCache(null);
      return { ok: false, snapshot: unavailable('temporarily-unavailable', 'Cursor 账号已切换，请刷新额度') };
    }
    const currentTokenHash = cursorTokenHash(currentCredentials.token);
    if ((lastTokenHash !== null && expectedTokenHash !== lastTokenHash) || currentTokenHash !== expectedTokenHash) {
      return { ok: false, snapshot: unavailable('temporarily-unavailable', 'Cursor 登录令牌已更新，请刷新额度', true) };
    }
    return { ok: true };
  } catch (error) {
    if (generation !== cacheGeneration || expectedKey !== lastCredentialKey) {
      return { ok: false, snapshot: invalidatedSnapshot() };
    }
    if (lastTokenHash !== null && expectedTokenHash !== lastTokenHash) {
      return { ok: false, snapshot: unavailable('temporarily-unavailable', 'Cursor 登录令牌已更新，请刷新额度', true) };
    }
    if (error instanceof CursorCredentialError && (error.kind === 'not-installed' || error.kind === 'not-signed-in')) {
      const snap = error.kind === 'not-installed'
        ? unavailable('not-installed', '未检测到本机 Cursor')
        : unavailable('not-signed-in', error.detail ?? '请先登录 Cursor');
      clearCursorCache(snap);
      return {
        ok: false,
        snapshot: snap,
      };
    }
    if (
      error instanceof CursorCredentialError &&
      error.kind === 'unavailable' &&
      (!error.rawTokenHash || error.rawTokenHash !== lastRawTokenHash)
    ) {
      const snap = unavailable('temporarily-unavailable', error.detail ?? '暂时无法读取 Cursor 订阅配额', Boolean(error.rawTokenHash));
      clearCursorCache(snap);
      return {
        ok: false,
        snapshot: snap,
      };
    }
    return { ok: false, snapshot: unavailable('temporarily-unavailable', '暂时无法读取 Cursor 订阅配额', true) };
  }
}

async function fetchFreshCursorSubscription(
  credentials: CursorCredentials,
  key: string,
  tokenHash: string,
  baseUrl: string,
  generation: number,
  options: CursorSubscriptionReadOptions,
): Promise<CursorSubscriptionSnapshot> {
  try {
    const snapshot = await fetchCursorSubscription(credentials, options.fetch);
    const verified = await verifyDiskCredentials(options, key, tokenHash, generation, baseUrl);
    if (!verified.ok) return verified.snapshot;
    if (snapshot.status === 'ready') {
      markQuotaIdentity(snapshot, credentials);
      if (generation === cacheGeneration && key === lastCredentialKey && tokenHash === lastTokenHash) {
        lastSuccess = { key, tokenHash, snapshot };
      }
    } else {
      if (generation === cacheGeneration && key === lastCredentialKey && tokenHash === lastTokenHash) {
        lastSuccess = null;
      }
    }
    return snapshot;
  } catch {
    const verified = await verifyDiskCredentials(options, key, tokenHash, generation, baseUrl);
    if (!verified.ok) return verified.snapshot;
    return staleFallback(key, '暂时无法读取 Cursor 订阅配额', true);
  }
}

export function configureCursorSubscriptionReader(
  options: CursorSubscriptionReadOptions = {},
): void {
  credentialOptions = options;
}

function recordNegativeCursorRead(
  readOrder: number,
  snapshot: CursorSubscriptionSnapshot,
): CursorSubscriptionSnapshot {
  if (readOrder >= latestObservedOrder) {
    latestObservedOrder = readOrder;
    clearCursorCache(snapshot);
    return snapshot;
  }
  return lastCredentialKey === null
    ? (latestNegativeSnapshot ?? snapshot)
    : unavailable('temporarily-unavailable', 'Cursor 账号已切换，请刷新额度');
}

export async function readCursorSubscription(
  options: CursorSubscriptionReadOptions = {},
): Promise<CursorSubscriptionSnapshot> {
  const readOrder = ++credentialReadSeq;
  const merged = { ...credentialOptions, ...options };
  const baseUrl = resolveOfficialCursorBaseUrl();
  if (!baseUrl) {
    return recordNegativeCursorRead(readOrder, unavailable('custom-provider', '自定义 Cursor 地址无法获取订阅配额'));
  }
  let credentials: CursorCredentials;
  try {
    credentials = await readCursorCredentials(merged);
  } catch (error) {
    if (error instanceof CursorCredentialError) {
      if (error.kind === 'not-installed' || error.kind === 'not-signed-in') {
        return recordNegativeCursorRead(
          readOrder,
          error.kind === 'not-installed'
            ? unavailable('not-installed', '未检测到本机 Cursor')
            : unavailable('not-signed-in', error.detail ?? '请先登录 Cursor'),
        );
      }
      if (error.kind === 'unavailable') {
        if (!error.rawTokenHash || !lastRawTokenHash || error.rawTokenHash !== lastRawTokenHash || !lastCredentialKey) {
          return recordNegativeCursorRead(
            readOrder,
            unavailable(
              'temporarily-unavailable',
              error.detail ?? '暂时无法读取 Cursor 登录信息',
              Boolean(error.rawTokenHash),
            ),
          );
        }
        if (readOrder < latestObservedOrder) {
          if (lastCredentialKey === null) {
            return latestNegativeSnapshot ?? unavailable(
              'temporarily-unavailable',
              error.detail ?? '暂时无法读取 Cursor 登录信息',
              Boolean(error.rawTokenHash),
            );
          }
        } else {
          latestObservedOrder = readOrder;
          latestNegativeSnapshot = null;
        }
        return staleFallback(lastCredentialKey, error.detail ?? '暂时无法读取 Cursor 登录信息', true);
      }
    }
    return recordNegativeCursorRead(readOrder, unavailable('temporarily-unavailable', '暂时无法读取 Cursor 登录信息'));
  }

  const key = cursorCredentialKey(credentials, baseUrl);
  const tokenHash = cursorTokenHash(credentials.token);
  if (readOrder < latestObservedOrder) {
    if (lastCredentialKey === null) {
      return latestNegativeSnapshot ?? unavailable('not-signed-in', '请先登录 Cursor');
    }
    if (key !== lastCredentialKey) {
      return unavailable('temporarily-unavailable', 'Cursor 账号已切换，请刷新额度');
    }
  } else {
    latestObservedOrder = readOrder;
    latestNegativeSnapshot = null;
    if (key !== lastCredentialKey) {
      lastSuccess = null;
      requestInFlight = null;
      lastCredentialKey = key;
      cacheGeneration += 1;
    } else if (lastTokenHash !== null && tokenHash !== lastTokenHash) {
      if (requestInFlight && requestInFlight.tokenHash !== tokenHash) {
        requestInFlight = null;
      }
    }
    lastTokenHash = tokenHash;
    lastRawTokenHash = credentials.rawTokenHash ?? null;
  }

  const cached = lastSuccess && lastSuccess.key === key ? lastSuccess.snapshot : null;
  const cacheAge = cached?.fetchedAt
    ? Date.now() - cached.fetchedAt * 1_000
    : Number.POSITIVE_INFINITY;
  if (!merged.forceRefresh && cached && cacheAge <= CACHE_TTL_MS) return cached;
  if (
    requestInFlight
    && requestInFlight.key === key
    && !merged.forceRefresh
    && (requestInFlight.tokenHash === tokenHash || requestInFlight.tokenHash === lastTokenHash)
  ) {
    return requestInFlight.promise;
  }
  if (lastTokenHash !== null && tokenHash !== lastTokenHash) {
    return unavailable('temporarily-unavailable', 'Cursor 登录令牌已更新，请刷新额度', true);
  }
  if (requestInFlight && requestInFlight.key === key && requestInFlight.tokenHash === tokenHash && merged.forceRefresh) {
    await requestInFlight.promise.catch(() => {});
  }
  if (lastCredentialKey === null) {
    return latestNegativeSnapshot ?? unavailable('not-signed-in', '请先登录 Cursor');
  }
  if (key !== lastCredentialKey) {
    return unavailable('temporarily-unavailable', 'Cursor 账号已切换，请刷新额度');
  }
  if (lastTokenHash !== null && tokenHash !== lastTokenHash) {
    return unavailable('temporarily-unavailable', 'Cursor 登录令牌已更新，请刷新额度', true);
  }
  const generation = cacheGeneration;
  const pending = fetchFreshCursorSubscription(credentials, key, tokenHash, baseUrl, generation, merged);
  requestInFlight = { key, tokenHash, promise: pending };
  try {
    return await pending;
  } finally {
    if (requestInFlight?.promise === pending) requestInFlight = null;
  }
}
