import { quotaNodeFetch } from './quota-fetch-state.js';
import { markQuotaIdentity } from './quota-identity.js';
import { createDecipheriv, createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';
import {
  mapZcodeQuota,
  zcodePlanLabel,
  zcodeResponseAuthFailed,
  type ZcodeSubscriptionSnapshot,
} from '../shared/zcode-subscription.js';

const REQUEST_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 60_000;
const ZCODE_BILLING_URL = 'https://zcode.z.ai/api/v1/zcode-plan/billing/current';
const BUILTIN_PROVIDER_IDS = new Set([
  'builtin:zai',
  'builtin:zai-coding-plan',
  'builtin:zai-start-plan',
  'builtin:bigmodel',
  'builtin:bigmodel-coding-plan',
  'builtin:bigmodel-start-plan',
]);

interface ZcodeAccountCredentials {
  token: string;
  /**
   * BigModel's quota endpoint validates `oauth:bigmodel:access_token` instead
   * of the zcode JWT that authorizes the billing endpoint.
   */
  quotaToken?: string;
  provider: 'zai' | 'bigmodel';
}

let lastSuccess: { key: string; snapshot: ZcodeSubscriptionSnapshot } | null = null;
let lastCredentialKey: string | null = null;
let cacheGeneration = 0;
let credentialReadSeq = 0;
let latestObservedOrder = 0;
let latestNegativeSnapshot: ZcodeSubscriptionSnapshot | null = null;
let requestInFlight: { key: string; promise: Promise<ZcodeSubscriptionSnapshot> } | null = null;

function clearZcodeCache(negativeSnapshot: ZcodeSubscriptionSnapshot | null = null): void {
  lastSuccess = null;
  lastCredentialKey = null;
  requestInFlight = null;
  cacheGeneration += 1;
  latestNegativeSnapshot = negativeSnapshot;
}

function zcodeCredentialKey(credentials: ZcodeAccountCredentials): string {
  return createHash('sha256')
    .update(`${credentials.provider}\0${credentials.token}\0${credentials.quotaToken ?? ''}`)
    .digest('hex');
}

function expandHome(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir(), value.slice(2));
  return path.resolve(value);
}

function zcodeHome(): string {
  const configured = process.env.ZCODE_HOME?.trim();
  return configured ? expandHome(configured) : path.join(homedir(), '.zcode');
}

function credentialsPath(): string {
  return path.join(zcodeHome(), 'v2', 'credentials.json');
}

function configPath(): string {
  return path.join(zcodeHome(), 'v2', 'config.json');
}

function unavailable(
  status: Exclude<ZcodeSubscriptionSnapshot['status'], 'ready'>,
  message: string,
): ZcodeSubscriptionSnapshot {
  return {
    status,
    planLabel: null,
    provider: null,
    limits: [],
    fetchedAt: null,
    stale: false,
    message,
  };
}

function staleFallback(expectedKey: string, message: string): ZcodeSubscriptionSnapshot {
  if (!lastSuccess || lastSuccess.key !== expectedKey) return unavailable('temporarily-unavailable', message);
  return { ...lastSuccess.snapshot, stale: true, message };
}

function credentialSecret(): string {
  if (process.env.ZCODE_CREDENTIAL_SECRET) return process.env.ZCODE_CREDENTIAL_SECRET;
  let username = 'unknown';
  try { username = userInfo().username; } catch { /* fallback is intentional */ }
  return `zcode-credential-fallback:${process.platform}:${homedir()}:${username}`;
}

/** Decrypt ZCode's same-device `enc:v1` credential values without persisting plaintext. */
export function decryptZcodeCredential(value: unknown, secret = credentialSecret()): string | null {
  if (typeof value !== 'string' || !value.startsWith('enc:v1:')) return typeof value === 'string' ? value : null;
  try {
    const [nonce, tag, ciphertext] = value.slice('enc:v1:'.length).split('.');
    if (!nonce || !tag || !ciphertext) return null;
    const decipher = createDecipheriv(
      'aes-256-gcm',
      createHash('sha256').update(secret).digest(),
      Buffer.from(nonce, 'base64url'),
    );
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function extractBillingPlan(value: unknown): string | null {
  const root = asRecord(value);
  const data = asRecord(root?.data) ?? root;
  if (!data || !Array.isArray(data.plans)) return null;
  const active = data.plans.find((item) => {
    const plan = asRecord(item);
    return String(plan?.status ?? '').toLowerCase() === 'active';
  });
  const plan = asRecord(active);
  return zcodePlanLabel(plan?.plan_id ?? plan?.name);
}

type ZcodeReadFile = (filePath: string) => Promise<string>;
const defaultReadTextFile: ZcodeReadFile = (filePath) => readFile(filePath, 'utf8');

async function readZcodeCredentials(readText: ZcodeReadFile = defaultReadTextFile): Promise<ZcodeAccountCredentials | null> {
  try {
    const root = asRecord(JSON.parse(await readText(credentialsPath())));
    const active = decryptZcodeCredential(root?.['oauth:active_provider']);
    if (active !== 'zai' && active !== 'bigmodel') return null;
    const token = decryptZcodeCredential(root?.zcodejwttoken);
    // Each provider stores its platform token under `oauth:<provider>:*`;
    // fall back to the BigModel key for older single-provider layouts.
    const quotaToken = [`oauth:${active}:access_token`, 'oauth:bigmodel:access_token']
      .map((key) => decryptZcodeCredential(root?.[key]))
      .find((value) => typeof value === 'string' && value.length > 20) ?? undefined;
    const primary = token && token.length > 20
      ? token
      : quotaToken && quotaToken.length > 20
        ? quotaToken
        : null;
    if (!primary) return null;
    return {
      token: primary,
      quotaToken,
      provider: active,
    };
  } catch {
    return null;
  }
}

async function hasBuiltinAccountProvider(
  provider: ZcodeAccountCredentials['provider'],
  readText: ZcodeReadFile = defaultReadTextFile,
): Promise<boolean> {
  try {
    const root = asRecord(JSON.parse(await readText(configPath())));
    const providers = asRecord(root?.provider);
    if (!providers) return false;
    return [...BUILTIN_PROVIDER_IDS].some((id) =>
      id.includes(provider) && asRecord(providers[id])?.enabled === true,
    );
  } catch {
    return false;
  }
}

async function fetchJson(
  url: string,
  token: string,
  fetchImpl: typeof fetch = quotaNodeFetch,
): Promise<{ status: number; value: unknown }> {
  const response = await fetchImpl(url, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return { status: response.status, value: response.ok ? await response.json() : null };
}

function quotaUrl(provider: ZcodeAccountCredentials['provider']): string {
  const origin = provider === 'bigmodel' ? 'https://open.bigmodel.cn' : 'https://api.z.ai';
  return `${origin}/api/monitor/usage/quota/limit`;
}

async function verifyZcodeCredentials(
  expectedKey: string,
  generation: number,
  readText: ZcodeReadFile,
): Promise<{ ok: true } | { ok: false; snapshot: ZcodeSubscriptionSnapshot }> {
  if (generation !== cacheGeneration || expectedKey !== lastCredentialKey) {
    return { ok: false, snapshot: unavailable('temporarily-unavailable', 'ZCode 账号已切换，请刷新额度') };
  }
  if (!existsSync(zcodeHome())) {
    const snap = unavailable('not-installed', '未检测到本机 ZCode');
    clearZcodeCache(snap);
    return { ok: false, snapshot: snap };
  }
  const current = await readZcodeCredentials(readText);
  if (generation !== cacheGeneration || expectedKey !== lastCredentialKey) {
    return { ok: false, snapshot: unavailable('temporarily-unavailable', 'ZCode 账号已切换，请刷新额度') };
  }
  if (!current) {
    const snap = unavailable('not-signed-in', '请先通过 ZCode 账号授权登录');
    clearZcodeCache(snap);
    return { ok: false, snapshot: snap };
  }
  const currentKey = zcodeCredentialKey(current);
  if (currentKey !== expectedKey) {
    clearZcodeCache(null);
    return { ok: false, snapshot: unavailable('temporarily-unavailable', 'ZCode 账号已切换，请刷新额度') };
  }
  const builtin = await hasBuiltinAccountProvider(current.provider, readText);
  if (generation !== cacheGeneration || expectedKey !== lastCredentialKey) {
    return { ok: false, snapshot: unavailable('temporarily-unavailable', 'ZCode 账号已切换，请刷新额度') };
  }
  if (!builtin) {
    const snap = unavailable('custom-provider', '自定义模型无法获取配额');
    clearZcodeCache(snap);
    return { ok: false, snapshot: snap };
  }
  return { ok: true };
}

async function fetchFreshZcodeSubscription(
  credentials: ZcodeAccountCredentials,
  key: string,
  generation: number,
  fetchImpl: typeof fetch,
  readText: ZcodeReadFile,
): Promise<ZcodeSubscriptionSnapshot> {
  try {
    const [billing, quota] = await Promise.all([
      fetchJson(ZCODE_BILLING_URL, credentials.token, fetchImpl),
      fetchJson(quotaUrl(credentials.provider), credentials.quotaToken ?? credentials.token, fetchImpl),
    ]);
    const verified = await verifyZcodeCredentials(key, generation, readText);
    if (!verified.ok) return verified.snapshot;
    // BigModel wraps auth failures in an HTTP 200 body (`code: 401`), so the
    // body-level signal has to participate in the expiry decision.
    const billingAuthFailed =
      billing.status === 401 || billing.status === 403 || zcodeResponseAuthFailed(billing.value);
    const quotaAuthFailed =
      quota.status === 401 || quota.status === 403 || zcodeResponseAuthFailed(quota.value);
    if (billingAuthFailed && quotaAuthFailed) {
      if (generation === cacheGeneration && key === lastCredentialKey) lastSuccess = null;
      return unavailable('expired', 'ZCode 登录已过期，请重新登录');
    }
    if (billing.status === 429 || quota.status === 429) {
      return staleFallback(key, 'ZCode 配额请求过于频繁，请稍后重试');
    }
    const mapped = quota.status >= 200 && quota.status < 300 ? mapZcodeQuota(quota.value) : {
      planLabel: null,
      limits: [],
    };
    if (mapped.limits.length === 0) {
      return staleFallback(key, 'ZCode 暂未返回可用的订阅配额');
    }
    const snapshot: ZcodeSubscriptionSnapshot = {
      status: 'ready',
      planLabel: extractBillingPlan(billing.value) ?? mapped.planLabel,
      provider: credentials.provider,
      limits: mapped.limits,
      fetchedAt: Math.floor(Date.now() / 1_000),
      stale: false,
      message: null,
    };
    markQuotaIdentity(snapshot, credentials);
    if (generation === cacheGeneration && key === lastCredentialKey) {
      lastSuccess = { key, snapshot };
    }
    return snapshot;
  } catch {
    const verified = await verifyZcodeCredentials(key, generation, readText);
    if (!verified.ok) return verified.snapshot;
    return staleFallback(key, '网络异常，暂时无法读取 ZCode 配额');
  }
}

function recordNegativeZcodeRead(
  readOrder: number,
  snapshot: ZcodeSubscriptionSnapshot,
): ZcodeSubscriptionSnapshot {
  if (readOrder >= latestObservedOrder) {
    latestObservedOrder = readOrder;
    clearZcodeCache(snapshot);
    return snapshot;
  }
  return lastCredentialKey === null
    ? (latestNegativeSnapshot ?? snapshot)
    : unavailable('temporarily-unavailable', 'ZCode 账号已切换，请刷新额度');
}

/** Read-only ZCode account subscription lookup; manual API-key and third-party auth files are excluded. */
export async function readZcodeSubscription(
  options: { forceRefresh?: boolean; fetch?: typeof fetch; readFile?: ZcodeReadFile } = {},
): Promise<ZcodeSubscriptionSnapshot> {
  const readOrder = ++credentialReadSeq;
  const readText = options.readFile ?? defaultReadTextFile;
  if (!existsSync(zcodeHome())) {
    return recordNegativeZcodeRead(readOrder, unavailable('not-installed', '未检测到本机 ZCode'));
  }
  const credentials = await readZcodeCredentials(readText);
  if (!credentials) {
    return recordNegativeZcodeRead(readOrder, unavailable('not-signed-in', '请先通过 ZCode 账号授权登录'));
  }
  if (!await hasBuiltinAccountProvider(credentials.provider, readText)) {
    return recordNegativeZcodeRead(readOrder, unavailable('custom-provider', '自定义模型无法获取配额'));
  }
  const key = zcodeCredentialKey(credentials);
  if (readOrder < latestObservedOrder) {
    if (lastCredentialKey === null) {
      return latestNegativeSnapshot ?? unavailable('not-signed-in', '请先通过 ZCode 账号授权登录');
    }
    if (key !== lastCredentialKey) {
      return unavailable('temporarily-unavailable', 'ZCode 账号已切换，请刷新额度');
    }
  } else {
    latestObservedOrder = readOrder;
    latestNegativeSnapshot = null;
    if (key !== lastCredentialKey) {
      lastSuccess = null;
      requestInFlight = null;
      lastCredentialKey = key;
      cacheGeneration += 1;
    }
  }
  const cached = lastSuccess && lastSuccess.key === key ? lastSuccess.snapshot : null;
  const cacheAge = cached?.fetchedAt
    ? Date.now() - cached.fetchedAt * 1_000
    : Number.POSITIVE_INFINITY;
  if (!options.forceRefresh && cached && cacheAge <= CACHE_TTL_MS) return cached;
  if (requestInFlight && requestInFlight.key === key && !options.forceRefresh) return requestInFlight.promise;
  if (requestInFlight && requestInFlight.key === key && options.forceRefresh) {
    await requestInFlight.promise.catch(() => {});
  }
  if (lastCredentialKey === null) {
    return latestNegativeSnapshot ?? unavailable('not-signed-in', '请先通过 ZCode 账号授权登录');
  }
  if (key !== lastCredentialKey) {
    return unavailable('temporarily-unavailable', 'ZCode 账号已切换，请刷新额度');
  }
  const generation = cacheGeneration;
  const pending = fetchFreshZcodeSubscription(credentials, key, generation, options.fetch ?? quotaNodeFetch, readText);
  requestInFlight = { key, promise: pending };
  try {
    return await pending;
  } finally {
    if (requestInFlight?.promise === pending) requestInFlight = null;
  }
}

export { extractBillingPlan };
