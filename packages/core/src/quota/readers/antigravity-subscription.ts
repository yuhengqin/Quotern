import { quotaNodeFetch } from './quota-fetch-state.js';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { markQuotaIdentity } from './quota-identity.js';
import { canonicalSubscriptionPlanLabel } from '../shared/subscription-plan.js';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import {
  mapAntigravityModels,
  type AntigravitySubscriptionSnapshot,
} from '../shared/antigravity-subscription.js';

const REQUEST_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 60_000;
const CLOUD_CODE_URL = 'https://cloudcode-pa.googleapis.com';
const METADATA = { ideType: 'ANTIGRAVITY', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' };

interface GoogleCredentials { accessToken: string; expiresAt: number | null; }
export interface LocalLanguageServer { baseUrl: string; csrfToken: string; }
export interface AntigravitySubscriptionReadOptions {
  forceRefresh?: boolean;
  fetch?: typeof fetch;
  findLocalLanguageServer?: () => Promise<LocalLanguageServer | null>;
}

let lastSuccess: { key: string; snapshot: AntigravitySubscriptionSnapshot } | null = null;
let lastCredentialKey: string | null = null;
let cacheGeneration = 0;
let credentialReadSeq = 0;
let latestObservedOrder = 0;
let latestNegativeSnapshot: AntigravitySubscriptionSnapshot | null = null;
let requestInFlight: { key: string; promise: Promise<AntigravitySubscriptionSnapshot> } | null = null;
const execFile = promisify(execFileCallback);

function clearAntigravityCache(negativeSnapshot: AntigravitySubscriptionSnapshot | null = null): void {
  lastSuccess = null;
  lastCredentialKey = null;
  requestInFlight = null;
  cacheGeneration += 1;
  latestNegativeSnapshot = negativeSnapshot;
}

function antigravityCredentialKey(credentials: GoogleCredentials): string {
  return createHash('sha256').update(credentials.accessToken).digest('hex');
}

function antigravityHome(): string { return path.join(homedir(), '.gemini'); }

function unavailable(status: Exclude<AntigravitySubscriptionSnapshot['status'], 'ready'>, message: string): AntigravitySubscriptionSnapshot {
  return { status, planLabel: null, limits: [], fetchedAt: null, stale: false, message };
}

function staleFallback(expectedKey: string, message: string): AntigravitySubscriptionSnapshot {
  return lastSuccess && lastSuccess.key === expectedKey
    ? { ...lastSuccess.snapshot, stale: true, message }
    : unavailable('temporarily-unavailable', message);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function parseGoogleCredentials(value: unknown): GoogleCredentials | null {
  const root = asRecord(value);
  const accessToken = typeof root?.access_token === 'string' ? root.access_token.trim() : '';
  const rawExpiry = Number(root?.expiry_date ?? root?.expires_at);
  return accessToken ? {
    accessToken,
    expiresAt: Number.isFinite(rawExpiry) && rawExpiry > 0
      ? (rawExpiry < 10_000_000_000 ? rawExpiry * 1_000 : rawExpiry)
      : null,
  } : null;
}

async function readGoogleCredentials(): Promise<GoogleCredentials | null> {
  for (const filename of ['oauth_creds.json', 'google_accounts.json']) {
    try {
      const credentials = parseGoogleCredentials(JSON.parse(await readFile(path.join(antigravityHome(), filename), 'utf8')));
      if (credentials) return credentials;
    } catch { /* try the next official credential file */ }
  }
  return null;
}

function isInstalled(): boolean {
  const home = antigravityHome();
  return ['antigravity', 'antigravity-cli', 'antigravity-ide'].some((name) => existsSync(path.join(home, name)));
}

export function hasCustomAntigravityConfiguration(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.GOOGLE_API_KEY?.trim() || env.GEMINI_API_KEY?.trim() || env.GOOGLE_GEMINI_BASE_URL?.trim() || env.ANTIGRAVITY_BASE_URL?.trim());
}

async function requestCloudCode(endpoint: string, token: string, body: unknown, fetchImpl: typeof fetch = quotaNodeFetch): Promise<{ status: number; value: unknown }> {
  const response = await fetchImpl(`${CLOUD_CODE_URL}${endpoint}`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'User-Agent': 'antigravity' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return { status: response.status, value: response.ok ? await response.json() : null };
}

function projectId(value: unknown): string | null {
  const root = asRecord(value);
  const project = root?.cloudaicompanionProject ?? root?.project ?? root?.projectId;
  if (typeof project === 'string' && project) return project;
  const nested = asRecord(project);
  return typeof nested?.id === 'string' && nested.id ? nested.id : null;
}

function antigravityPlan(value: unknown): string | null {
  const root = asRecord(value);
  const tier = asRecord(root?.currentTier);
  return canonicalSubscriptionPlanLabel(tier?.name);
}

/** Discover the running official language server without logging its ephemeral CSRF token. */
async function findLocalLanguageServer(): Promise<LocalLanguageServer | null> {
  try {
    const { stdout } = await execFile('ps', ['-ax', '-o', 'command='], { timeout: 2_000, maxBuffer: 1_000_000 });
    for (const command of stdout.split('\n')) {
      if (!/language_server/i.test(command) || !/antigravity/i.test(command)) continue;
      const csrfToken = /(?:--csrf_token|--csrf-token|-csrf_token)\s+([^\s]+)/.exec(command)?.[1];
      const port = /(?:--extension_server_port|--https_server_port|-https_server_port)\s+(\d+)/.exec(command)?.[1];
      if (csrfToken && port) return { baseUrl: `http://127.0.0.1:${port}`, csrfToken };
    }
  } catch { /* Cloud Code is the intended fallback when the IDE is not running. */ }
  return null;
}

function localStatusModels(value: unknown): unknown {
  const root = asRecord(value);
  const status = asRecord(root?.userStatus) ?? root;
  const array = Array.isArray(asRecord(status?.cascadeModelConfigData)?.clientModelConfigs)
    ? asRecord(status?.cascadeModelConfigData)?.clientModelConfigs as unknown[]
    : [];
  const models: Record<string, unknown> = {};
  for (const config of array) {
    const item = asRecord(config);
    const alias = asRecord(item?.modelOrAlias);
    const id = typeof alias?.model === 'string' ? alias.model : typeof item?.label === 'string' ? item.label : null;
    if (id) models[id] = { displayName: item?.label, quotaInfo: item?.quotaInfo };
  }
  return { models };
}

function localStatusPlan(value: unknown): string | null {
  const root = asRecord(value);
  const status = asRecord(root?.userStatus) ?? root;
  const planInfo = asRecord(asRecord(status?.planStatus)?.planInfo);
  return canonicalSubscriptionPlanLabel(planInfo?.planName);
}

function pickLocalIdentityFields(record: Record<string, unknown> | null): Record<string, string> {
  if (!record) return {};
  const picked: Record<string, string> = {};
  for (const field of ['email', 'userId', 'id', 'accountId', 'uid', 'sub', 'name'] as const) {
    const raw = record[field];
    if (typeof raw === 'string' && raw.trim()) picked[field] = raw.trim();
  }
  return picked;
}

function localStatusSignature(
  value: unknown,
  planLabel: string | null,
  limits: AntigravitySubscriptionSnapshot['limits'],
): string {
  const root = asRecord(value);
  const status = asRecord(root?.userStatus) ?? root;
  const identity = {
    root: pickLocalIdentityFields(root),
    status: pickLocalIdentityFields(status),
    user: pickLocalIdentityFields(asRecord(status?.user)),
    account: pickLocalIdentityFields(asRecord(status?.account)),
  };
  const hasExplicitIdentity = Object.values(identity).some((group) => Object.keys(group).length > 0);
  const payload = hasExplicitIdentity ? identity : { planLabel, limits };
  return `${hasExplicitIdentity ? 'id' : 'shape'}:${createHash('sha256').update(JSON.stringify(payload)).digest('hex')}`;
}

type LocalServerQueryResult =
  | { kind: 'ok'; planLabel: string | null; limits: AntigravitySubscriptionSnapshot['limits']; signature: string }
  | { kind: 'http-error'; status: number }
  | { kind: 'empty' }
  | { kind: 'error' };

function sameLocalServer(a: LocalLanguageServer | null, b: LocalLanguageServer | null): boolean {
  return Boolean(a && b && a.baseUrl === b.baseUrl && a.csrfToken === b.csrfToken);
}

async function queryLocalLanguageServer(
  server: LocalLanguageServer,
  fetchImpl: typeof fetch,
): Promise<LocalServerQueryResult> {
  try {
    const response = await fetchImpl(`${server.baseUrl}/exa.language_server_pb.LanguageServerService/GetUserStatus`, {
      method: 'POST',
      headers: {
        Accept: 'application/json', 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1',
        'X-Codeium-Csrf-Token': server.csrfToken,
      },
      body: JSON.stringify({ metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' } }),
      redirect: 'error',
      signal: AbortSignal.timeout(2_500),
    });
    if (!response.ok) return { kind: 'http-error', status: response.status };
    const value = await response.json();
    const limits = mapAntigravityModels(localStatusModels(value));
    if (!limits.length) return { kind: 'empty' };
    const planLabel = localStatusPlan(value);
    return { kind: 'ok', planLabel, limits, signature: localStatusSignature(value, planLabel, limits) };
  } catch {
    return { kind: 'error' };
  }
}

type LocalQuotaResult =
  | { kind: 'absent' }
  | { kind: 'switched' }
  | { kind: 'unavailable'; status?: number }
  | { kind: 'ready'; planLabel: string | null; limits: AntigravitySubscriptionSnapshot['limits']; server: LocalLanguageServer };

async function readLocalLanguageServerQuota(
  fetchImpl: typeof fetch = quotaNodeFetch,
  findServer: () => Promise<LocalLanguageServer | null> = findLocalLanguageServer,
): Promise<LocalQuotaResult> {
  const serverBefore = await findServer();
  if (!serverBefore) return { kind: 'absent' };
  const first = await queryLocalLanguageServer(serverBefore, fetchImpl);
  const serverAfterFirst = await findServer();
  if (first.kind !== 'ok') {
    if (serverAfterFirst && !sameLocalServer(serverBefore, serverAfterFirst)) {
      return { kind: 'switched' };
    }
    return { kind: 'absent' };
  }
  if (!sameLocalServer(serverBefore, serverAfterFirst)) {
    return { kind: 'switched' };
  }
  // Re-probe the same loopback server to detect in-place IDE account switches.
  const confirmed = await queryLocalLanguageServer(serverAfterFirst!, fetchImpl);
  const serverAfterConfirm = await findServer();
  if (!sameLocalServer(serverBefore, serverAfterConfirm)) {
    return { kind: 'switched' };
  }
  if (confirmed.kind === 'http-error') {
    return { kind: 'unavailable', status: confirmed.status };
  }
  if (confirmed.kind !== 'ok') {
    return { kind: 'unavailable' };
  }
  if (confirmed.signature !== first.signature) {
    return { kind: 'switched' };
  }
  return { kind: 'ready', planLabel: confirmed.planLabel, limits: confirmed.limits, server: serverBefore };
}

async function verifyAntigravityCredentials(
  expectedKey: string,
  generation: number,
): Promise<{ ok: true } | { ok: false; snapshot: AntigravitySubscriptionSnapshot }> {
  const invalidatedSnapshot = (): AntigravitySubscriptionSnapshot => (
    lastCredentialKey === null
      ? (latestNegativeSnapshot ?? unavailable('not-signed-in', '请先登录 Antigravity'))
      : unavailable('temporarily-unavailable', 'Antigravity 账号已切换，请刷新额度')
  );
  if (generation !== cacheGeneration || expectedKey !== lastCredentialKey) {
    return { ok: false, snapshot: invalidatedSnapshot() };
  }
  if (!isInstalled()) {
    const snap = unavailable('not-installed', '未检测到本机 Antigravity');
    if (generation === cacheGeneration && expectedKey === lastCredentialKey) clearAntigravityCache(snap);
    return { ok: false, snapshot: snap };
  }
  const current = await readGoogleCredentials();
  if (generation !== cacheGeneration || expectedKey !== lastCredentialKey) {
    return { ok: false, snapshot: invalidatedSnapshot() };
  }
  if (!current) {
    const snap = unavailable('not-signed-in', '请先登录 Antigravity');
    clearAntigravityCache(snap);
    return { ok: false, snapshot: snap };
  }
  if (current.expiresAt !== null && current.expiresAt <= Date.now()) {
    const snap = unavailable('expired', 'Antigravity 登录已过期，请重新登录');
    clearAntigravityCache(snap);
    return { ok: false, snapshot: snap };
  }
  const currentKey = antigravityCredentialKey(current);
  if (currentKey !== expectedKey) {
    clearAntigravityCache(null);
    return { ok: false, snapshot: unavailable('temporarily-unavailable', 'Antigravity 账号已切换，请刷新额度') };
  }
  return { ok: true };
}

async function fetchFreshAntigravitySubscription(
  credentials: GoogleCredentials,
  key: string,
  generation: number,
  fetchImpl: typeof fetch,
  findServer: () => Promise<LocalLanguageServer | null>,
): Promise<AntigravitySubscriptionSnapshot> {
  try {
    const local = await readLocalLanguageServerQuota(fetchImpl, findServer);
    if (local.kind === 'switched') {
      if (generation === cacheGeneration && key === lastCredentialKey) lastSuccess = null;
      return unavailable('temporarily-unavailable', 'Antigravity 账号已切换，请刷新额度');
    }
    if (local.kind === 'unavailable') {
      const verified = await verifyAntigravityCredentials(key, generation);
      if (!verified.ok) return verified.snapshot;
      if (local.status === 401 || local.status === 403) {
        if (generation === cacheGeneration && key === lastCredentialKey) lastSuccess = null;
        return unavailable('expired', 'Antigravity 登录已过期，请重新登录');
      }
      if (local.status === 429) {
        return unavailable('temporarily-unavailable', 'Antigravity 配额请求过于频繁，请稍后重试');
      }
      return unavailable('temporarily-unavailable', '暂时无法读取 Antigravity 订阅配额');
    }
    if (local.kind === 'ready') {
      const verified = await verifyAntigravityCredentials(key, generation);
      if (!verified.ok) return verified.snapshot;
      const finalServer = await findServer();
      if (generation !== cacheGeneration || key !== lastCredentialKey) {
        return lastCredentialKey === null
          ? (latestNegativeSnapshot ?? unavailable('not-signed-in', '请先登录 Antigravity'))
          : unavailable('temporarily-unavailable', 'Antigravity 账号已切换，请刷新额度');
      }
      if (!sameLocalServer(local.server, finalServer)) {
        return unavailable('temporarily-unavailable', 'Antigravity 账号已切换，请刷新额度');
      }
      // The IDE engine and Gemini OAuth file may belong to different accounts.
      // Never cache IDE snapshots under Gemini's credential key or attribute historical samples without an identity.
      lastSuccess = null;
      return { status: 'ready', planLabel: local.planLabel, limits: local.limits, fetchedAt: Math.floor(Date.now() / 1_000), stale: false, message: null };
    }
    const assist = await requestCloudCode('/v1internal:loadCodeAssist', credentials.accessToken, { metadata: METADATA }, fetchImpl);
    const verifiedAssist = await verifyAntigravityCredentials(key, generation);
    if (!verifiedAssist.ok) return verifiedAssist.snapshot;
    if (assist.status === 401 || assist.status === 403) {
      if (generation === cacheGeneration && key === lastCredentialKey) lastSuccess = null;
      return unavailable('expired', 'Antigravity 登录已过期，请重新登录');
    }
    if (assist.status === 429) return staleFallback(key, 'Antigravity 配额请求过于频繁，请稍后重试');
    if (assist.status < 200 || assist.status >= 300) return staleFallback(key, '暂时无法读取 Antigravity 订阅配额');
    const models = await requestCloudCode('/v1internal:fetchAvailableModels', credentials.accessToken, projectId(assist.value) ? { project: projectId(assist.value) } : {}, fetchImpl);
    const verifiedModels = await verifyAntigravityCredentials(key, generation);
    if (!verifiedModels.ok) return verifiedModels.snapshot;
    if (models.status === 401 || models.status === 403) {
      if (generation === cacheGeneration && key === lastCredentialKey) lastSuccess = null;
      return unavailable('expired', 'Antigravity 登录已过期，请重新登录');
    }
    if (models.status === 429) return staleFallback(key, 'Antigravity 配额请求过于频繁，请稍后重试');
    const limits = models.status >= 200 && models.status < 300 ? mapAntigravityModels(models.value) : [];
    if (!limits.length) return staleFallback(key, 'Antigravity 暂未返回可用的订阅配额');
    const snapshot: AntigravitySubscriptionSnapshot = { status: 'ready', planLabel: antigravityPlan(assist.value), limits, fetchedAt: Math.floor(Date.now() / 1_000), stale: false, message: null };
    markQuotaIdentity(snapshot, credentials);
    if (generation === cacheGeneration && key === lastCredentialKey) {
      lastSuccess = { key, snapshot };
    }
    return snapshot;
  } catch {
    const verified = await verifyAntigravityCredentials(key, generation);
    if (!verified.ok) return verified.snapshot;
    return staleFallback(key, '网络异常，暂时无法读取 Antigravity 配额');
  }
}

function recordNegativeAntigravityRead(
  readOrder: number,
  snapshot: AntigravitySubscriptionSnapshot,
): AntigravitySubscriptionSnapshot {
  if (readOrder >= latestObservedOrder) {
    latestObservedOrder = readOrder;
    clearAntigravityCache(snapshot);
    return snapshot;
  }
  return lastCredentialKey === null
    ? (latestNegativeSnapshot ?? snapshot)
    : unavailable('temporarily-unavailable', 'Antigravity 账号已切换，请刷新额度');
}

/** Read-only official Antigravity account quota lookup; no tokens are refreshed or persisted. */
export async function readAntigravitySubscription(options: AntigravitySubscriptionReadOptions = {}): Promise<AntigravitySubscriptionSnapshot> {
  const readOrder = ++credentialReadSeq;
  const findServer = options.findLocalLanguageServer ?? findLocalLanguageServer;
  if (hasCustomAntigravityConfiguration(process.env)) {
    return recordNegativeAntigravityRead(readOrder, unavailable('custom-provider', '自定义模型无法获取配额'));
  }
  if (!isInstalled()) {
    return recordNegativeAntigravityRead(readOrder, unavailable('not-installed', '未检测到本机 Antigravity'));
  }
  const credentials = await readGoogleCredentials();
  if (!credentials) {
    return recordNegativeAntigravityRead(readOrder, unavailable('not-signed-in', '请先登录 Antigravity'));
  }
  if (credentials.expiresAt !== null && credentials.expiresAt <= Date.now()) {
    return recordNegativeAntigravityRead(readOrder, unavailable('expired', 'Antigravity 登录已过期，请重新登录'));
  }
  const localServer = await findServer();
  const key = antigravityCredentialKey(credentials);
  if (readOrder < latestObservedOrder) {
    if (lastCredentialKey === null) {
      return latestNegativeSnapshot ?? unavailable('not-signed-in', '请先登录 Antigravity');
    }
    if (key !== lastCredentialKey) {
      return unavailable('temporarily-unavailable', 'Antigravity 账号已切换，请刷新额度');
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
  const inFlightKey = localServer
    ? `${key}|local:${createHash('sha256').update(`${localServer.baseUrl}\0${localServer.csrfToken}`).digest('hex')}`
    : key;
  const cached = !localServer && lastSuccess && lastSuccess.key === key ? lastSuccess.snapshot : null;
  const cacheAge = cached?.fetchedAt ? Date.now() - cached.fetchedAt * 1_000 : Number.POSITIVE_INFINITY;
  if (!options.forceRefresh && cached && cacheAge <= CACHE_TTL_MS) return cached;
  if (requestInFlight && requestInFlight.key === inFlightKey && !options.forceRefresh) return requestInFlight.promise;
  if (requestInFlight && requestInFlight.key === inFlightKey && options.forceRefresh) {
    await requestInFlight.promise.catch(() => {});
  }
  if (lastCredentialKey === null) {
    return latestNegativeSnapshot ?? unavailable('not-signed-in', '请先登录 Antigravity');
  }
  if (key !== lastCredentialKey) {
    return unavailable('temporarily-unavailable', 'Antigravity 账号已切换，请刷新额度');
  }
  const generation = cacheGeneration;
  const pending = fetchFreshAntigravitySubscription(credentials, key, generation, options.fetch ?? quotaNodeFetch, findServer);
  requestInFlight = { key: inFlightKey, promise: pending };
  try { return await pending; } finally { if (requestInFlight?.promise === pending) requestInFlight = null; }
}
