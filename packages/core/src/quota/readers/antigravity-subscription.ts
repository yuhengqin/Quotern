import { findQuotaCli, hasDesktopApp } from './cli-runtime.js';
import { quotaNodeFetch } from './quota-fetch-state.js';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { markQuotaEvidence, markQuotaIdentity } from './quota-identity.js';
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

async function isInstalled(): Promise<boolean> {
  const home = antigravityHome();
  return ['antigravity', 'antigravity-cli', 'antigravity-ide'].some(name => existsSync(path.join(home, name)))
    || await hasDesktopApp('Antigravity', 'Antigravity IDE')
    || Boolean(await findQuotaCli('agy', undefined, process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'agy', 'bin')] : []));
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

const processOptions = { timeout: 2000, maxBuffer: 1_000_000 };
const enginePath = /\/(?:Antigravity(?: IDE)?\.app\/Contents\/Resources|antigravity(?:-ide)?)(?:\/app\/extensions\/antigravity)?\/bin\/language_server(?:_[a-z0-9_]+)?$/i;

export function parseAntigravityHub(name: string, value: unknown): (LocalLanguageServer & { pid: number }) | null {
  const row = asRecord(value);
  const pid = row?.pid, port = row?.httpPort, token = row?.csrfToken;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 ||
      typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 || name !== 'hub_' + port + '.json' ||
      typeof token !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(token)) return null;
  return { pid, baseUrl: 'http://127.0.0.1:' + port, csrfToken: token };
}

async function ownsListener(pid: number, port: number): Promise<boolean> {
  if (process.platform === 'darwin') {
    const { stdout } = await execFile('/bin/ps', ['-p', String(pid), '-o', 'uid=,comm='], processOptions);
    const row = /^\s*(\d+)\s+(.+)$/.exec(stdout.trim());
    if (!row || Number(row[1]) !== process.getuid?.() || !enginePath.test(row[2])) return false;
    const listener = await execFile('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], processOptions);
    return listener.stdout.split('\n').includes('n127.0.0.1:' + port);
  }
  const proc = '/proc/' + pid;
  if ((await lstat(proc)).uid !== process.getuid?.() || !enginePath.test(await readlink(proc + '/exe'))) return false;
  const address = '0100007F:' + port.toString(16).toUpperCase().padStart(4, '0');
  const entry = (await readFile(proc + '/net/tcp', 'utf8')).split('\n').map(line => line.trim().split(/\s+/))
    .find(fields => fields[1] === address && fields[3] === '0A');
  if (!entry?.[9]) return false;
  for (const fd of (await readdir(proc + '/fd')).slice(0, 512)) {
    try { if (await readlink(proc + '/fd/' + fd) === 'socket:[' + entry[9] + ']') return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return false;
}

/** The desktop hub advertises its assigned port here, even when both process flags say 0. */
async function findLocalLanguageServer(): Promise<LocalLanguageServer | null> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return null;
  const directory = path.join(antigravityHome(), 'antigravity', 'daemon');
  let names: string[] = [];
  try { names = (await readdir(directory)).filter(name => /^hub_\d{1,5}\.json$/.test(name)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (names.length > 16) throw Error('Ambiguous Antigravity hubs');
  let active: LocalLanguageServer | null = null;
  for (const name of names) {
    const file = path.join(directory, name);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) || stat.size > 16384) throw Error('Invalid hub file');
    const hub = parseAntigravityHub(name, JSON.parse(await readFile(file, 'utf8')));
    if (!hub) throw Error('Invalid hub');
    try { process.kill(hub.pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue; throw error; }
    if (active || !await ownsListener(hub.pid, Number(new URL(hub.baseUrl).port))) throw Error('Ambiguous Antigravity listener');
    active = hub;
  }
  if (active) return active;
  // Legacy IDE builds pass the token in argv. Inspect only matching processes of this user.
  const ps = process.platform === 'darwin' ? '/bin/ps' : '/usr/bin/ps';
  const { stdout } = await execFile(ps, ['-U', String(process.getuid!()), '-o', 'pid=,comm='], processOptions);
  for (const line of stdout.split('\n')) {
    const row = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!row || !(enginePath.test(row[2]) || /^language_server/.test(row[2]))) continue;
    const { stdout: command } = await execFile(ps, ['-ww', '-p', row[1], '-o', 'command='], processOptions);
    if (!/antigravity/i.test(command) || /--standalone\b/.test(command)) continue;
    const csrfToken = /(?:--csrf_token|--csrf-token|-csrf_token)[ =](\S+)/.exec(command)?.[1];
    const port = Number(/--(?:http_server_port|extension_server_port)[ =](\d+)/.exec(command)?.[1]);
    if (!csrfToken || !port || port > 65535 || active || !await ownsListener(Number(row[1]), port)) throw Error('Unverified IDE listener');
    active = { baseUrl: 'http://127.0.0.1:' + port, csrfToken };
  }
  return active;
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
  for (const field of ['email', 'userId', 'id', 'accountId', 'uid', 'sub'] as const) {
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

async function readLocalLanguageServerQuota(
  server: LocalLanguageServer, fetchImpl: typeof fetch, findServer: () => Promise<LocalLanguageServer | null>,
  order: number,
): Promise<AntigravitySubscriptionSnapshot> {
  const changed = () => unavailable('temporarily-unavailable', 'Antigravity 账号或本地服务已变化，请刷新额度');
  let first: string | undefined;
  for (let probe = 0; probe < 2; probe++) {
    const result = await queryLocalLanguageServer(server, fetchImpl);
    if (!sameLocalServer(server, await findServer()) || order !== latestObservedOrder) return changed();
    if (result.kind === 'http-error' && (result.status === 401 || result.status === 403)) {
      return unavailable('access-denied', '无法访问 Antigravity 本地服务，请检查应用登录与权限');
    }
    if (result.kind === 'http-error' && result.status === 429) {
      return unavailable('temporarily-unavailable', 'Antigravity 配额请求过于频繁，请稍后重试');
    }
    if (result.kind !== 'ok') return unavailable('temporarily-unavailable', result.kind === 'empty'
      ? 'Antigravity 未返回模型额度，请检查应用登录状态' : '暂时无法读取 Antigravity 本地配额');
    if (first === undefined) { first = result.signature; continue; }
    if (first !== result.signature) return changed();
    const at = Math.floor(Date.now() / 1000);
    const snapshot: AntigravitySubscriptionSnapshot = { status: 'ready', planLabel: result.planLabel, limits: result.limits, fetchedAt: at, stale: false, message: null };
    // A stable local identity can isolate samples. The shape of quota windows alone never identifies a user.
    const verified = first.startsWith('id:');
    if (verified) markQuotaIdentity(snapshot, ['antigravity-ide', first]);
    return markQuotaEvidence(snapshot, { source: 'native', observer: 'Antigravity 本地服务', observedAt: at, identityVerified: verified });
  }
  return changed();
}

async function verifyAntigravityCredentials(
  expectedKey: string,
  generation: number,
): Promise<{ ok: true } | { ok: false; snapshot: AntigravitySubscriptionSnapshot }> {
  const invalidatedSnapshot = (): AntigravitySubscriptionSnapshot => (
    lastCredentialKey === null
      ? (latestNegativeSnapshot ?? unavailable('temporarily-unavailable', '请打开 Antigravity 并确认已登录'))
      : unavailable('temporarily-unavailable', 'Antigravity 账号已切换，请刷新额度')
  );
  if (generation !== cacheGeneration || expectedKey !== lastCredentialKey) {
    return { ok: false, snapshot: invalidatedSnapshot() };
  }
  if (!await isInstalled()) {
    const snap = unavailable('not-installed', '未检测到本机 Antigravity');
    if (generation === cacheGeneration && expectedKey === lastCredentialKey) clearAntigravityCache(snap);
    return { ok: false, snapshot: snap };
  }
  const current = await readGoogleCredentials();
  if (generation !== cacheGeneration || expectedKey !== lastCredentialKey) {
    return { ok: false, snapshot: invalidatedSnapshot() };
  }
  if (!current) {
    const snap = unavailable('not-signed-in', '未找到原有云端登录，请检查 Antigravity 登录状态');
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
): Promise<AntigravitySubscriptionSnapshot> {
  try {
    const assist = await requestCloudCode('/v1internal:loadCodeAssist', credentials.accessToken, { metadata: METADATA }, fetchImpl);
    const verifiedAssist = await verifyAntigravityCredentials(key, generation);
    if (!verifiedAssist.ok) return verifiedAssist.snapshot;
    if (assist.status === 403) { lastSuccess = null; return unavailable('access-denied', 'Antigravity 云端额度访问受限'); }
    if (assist.status === 401) {
      if (generation === cacheGeneration && key === lastCredentialKey) lastSuccess = null;
      return unavailable('expired', 'Antigravity 登录已过期，请重新登录');
    }
    if (assist.status === 429) return staleFallback(key, 'Antigravity 配额请求过于频繁，请稍后重试');
    if (assist.status < 200 || assist.status >= 300) return staleFallback(key, '暂时无法读取 Antigravity 订阅配额');
    const models = await requestCloudCode('/v1internal:fetchAvailableModels', credentials.accessToken, projectId(assist.value) ? { project: projectId(assist.value) } : {}, fetchImpl);
    const verifiedModels = await verifyAntigravityCredentials(key, generation);
    if (!verifiedModels.ok) return verifiedModels.snapshot;
    if (models.status === 403) { lastSuccess = null; return unavailable('access-denied', 'Antigravity 云端额度访问受限'); }
    if (models.status === 401) {
      if (generation === cacheGeneration && key === lastCredentialKey) lastSuccess = null;
      return unavailable('expired', 'Antigravity 登录已过期，请重新登录');
    }
    if (models.status === 429) return staleFallback(key, 'Antigravity 配额请求过于频繁，请稍后重试');
    const limits = models.status >= 200 && models.status < 300 ? mapAntigravityModels(models.value) : [];
    if (!limits.length) return staleFallback(key, 'Antigravity 暂未返回可用的订阅配额');
    const snapshot: AntigravitySubscriptionSnapshot = { status: 'ready', planLabel: antigravityPlan(assist.value), limits, fetchedAt: Math.floor(Date.now() / 1_000), stale: false, message: '使用 Gemini OAuth 账号查询的云端额度' };
    markQuotaEvidence(markQuotaIdentity(snapshot, credentials), {
      source: 'native', observer: 'Antigravity Cloud Code · Gemini OAuth', observedAt: snapshot.fetchedAt, identityVerified: false,
    });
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
  try {
    const server = await findServer();
    if (readOrder < latestObservedOrder) return unavailable('temporarily-unavailable', 'Antigravity 查询已更新，请刷新额度');
    if (server) {
      latestObservedOrder = readOrder;
      clearAntigravityCache();
      return await readLocalLanguageServerQuota(server, options.fetch ?? quotaNodeFetch, findServer, readOrder);
    }
  } catch {
    return recordNegativeAntigravityRead(readOrder, unavailable('temporarily-unavailable', '无法确认 Antigravity 本地服务，请检查运行中的实例'));
  }
  // A standalone desktop installation has its own account. A stopped hub must not
  // silently turn this into a quota card for a different Gemini CLI user.
  if (existsSync(path.join(antigravityHome(), 'antigravity', 'daemon'))) {
    return recordNegativeAntigravityRead(readOrder, unavailable('temporarily-unavailable', '请打开 Antigravity 并确认已登录'));
  }
  if (hasCustomAntigravityConfiguration(process.env)) {
    return recordNegativeAntigravityRead(readOrder, unavailable('custom-provider', '自定义模型无法获取配额'));
  }
  if (!await isInstalled()) {
    return recordNegativeAntigravityRead(readOrder, unavailable('not-installed', '未检测到本机 Antigravity'));
  }
  const credentials = await readGoogleCredentials();
  if (!credentials) {
    return recordNegativeAntigravityRead(readOrder, unavailable('temporarily-unavailable', '请打开 Antigravity 并确认已登录'));
  }
  if (credentials.expiresAt !== null && credentials.expiresAt <= Date.now()) {
    return recordNegativeAntigravityRead(readOrder, unavailable('expired', 'Antigravity 登录已过期，请重新登录'));
  }
  const key = antigravityCredentialKey(credentials);
  if (readOrder < latestObservedOrder) {
    if (lastCredentialKey === null) {
      return latestNegativeSnapshot ?? unavailable('temporarily-unavailable', '请打开 Antigravity 并确认已登录');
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
  const cached = lastSuccess && lastSuccess.key === key ? lastSuccess.snapshot : null;
  const cacheAge = cached?.fetchedAt ? Date.now() - cached.fetchedAt * 1_000 : Number.POSITIVE_INFINITY;
  if (!options.forceRefresh && cached && cacheAge <= CACHE_TTL_MS) return cached;
  if (requestInFlight && requestInFlight.key === key && !options.forceRefresh) return requestInFlight.promise;
  if (requestInFlight && requestInFlight.key === key && options.forceRefresh) {
    await requestInFlight.promise.catch(() => {});
  }
  if (lastCredentialKey === null) {
    return latestNegativeSnapshot ?? unavailable('temporarily-unavailable', '请打开 Antigravity 并确认已登录');
  }
  if (key !== lastCredentialKey) {
    return unavailable('temporarily-unavailable', 'Antigravity 账号已切换，请刷新额度');
  }
  const generation = cacheGeneration;
  const pending = fetchFreshAntigravitySubscription(credentials, key, generation, options.fetch ?? quotaNodeFetch);
  requestInFlight = { key, promise: pending };
  try { return await pending; } finally { if (requestInFlight?.promise === pending) requestInFlight = null; }
}
