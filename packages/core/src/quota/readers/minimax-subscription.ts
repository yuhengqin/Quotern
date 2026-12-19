import { findQuotaCli } from './cli-runtime.js';
import { quotaNodeFetch } from './quota-fetch-state.js';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createSubscriptionCache } from './subscription-cache.js';
import { openCodeHome } from './opencode-subscription.js';
import { readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { markQuotaIdentity } from './quota-identity.js';
import {
  mapMiniMaxAccountQuota,
  mapMiniMaxQuota,
  miniMaxResponseAuthFailed,
  type MiniMaxSubscriptionSnapshot,
} from '../shared/minimax-subscription.js';

const REQUEST_TIMEOUT_MS = 10_000;
const cache = createSubscriptionCache<MiniMaxSubscriptionSnapshot>();

const OFFICIAL_GLOBAL_ORIGIN = 'https://api.minimax.io';
const OFFICIAL_MAINLAND_ORIGIN = 'https://api.minimaxi.com';
// mcode's Token Plan tier and 5h/weekly windows live on the agent host and are
// authenticated with the OAuth login token, not an API key.
const AGENT_API_ORIGINS = {
  global: 'https://agent.minimax.io',
  mainland: 'https://agent.minimax.cn',
} as const;

interface MiniMaxCredentials {
  token: string;
  region: 'global' | 'mainland';
  kind: 'oauth' | 'api-key';
}

function expandHome(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir(), value.slice(2));
  return path.resolve(value);
}

/**
 * mcode 3.x keeps everything under `~/.minimax` (`MINIMAX_DATA_DIR` overrides);
 * `~/.minimax-code` is a legacy layout some Coding Plan setups still use.
 */
function minimaxDataHomes(): string[] {
  const homes: string[] = [];
  for (const value of [process.env.MINIMAX_CODE_HOME, process.env.MINIMAX_DATA_DIR, process.env.MAVIS_DATA_DIR]) {
    const trimmed = value?.trim();
    if (trimmed) homes.push(expandHome(trimmed));
  }
  if (homes.length) return [homes[0]!];
  homes.push(path.join(homedir(), '.minimax'), path.join(homedir(), '.minimax-code'));
  return [...new Set(homes)];
}

function unavailable(
  status: Exclude<MiniMaxSubscriptionSnapshot['status'], 'ready'>,
  message: string,
): MiniMaxSubscriptionSnapshot {
  return {
    status,
    planLabel: null,
    region: null,
    limits: [],
    fetchedAt: null,
    stale: false,
    message,
  };
}

function temporaryFailure(message: string): MiniMaxSubscriptionSnapshot {
  return unavailable('temporarily-unavailable', message);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function parseMiniMaxCredentials(value: unknown): { token: string; region: 'global' | 'mainland' } | null {
  if (typeof value === 'string') {
    const token = value.trim();
    return token.startsWith('sk-cp-') && token.length > 12
      ? { token, region: detectRegion(token) }
      : null;
  }
  const root = asRecord(value);
  if (!root) return null;
  const candidates = [
    root.type === 'api' ? root.key : null,
    root.api_key,
    root.apiKey,
    root.token,
    root.coding_plan_key,
    root.codingPlanKey,
    asRecord(root.auth)?.token,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().startsWith('sk-cp-') && candidate.trim().length > 12) {
      const token = candidate.trim();
      return { token, region: detectRegion(token) };
    }
  }
  return null;
}

function detectRegion(token: string): 'global' | 'mainland' {
  const base = process.env.MINIMAX_CODE_BASE_URL?.trim().replace(/\/+$/, '');
  if (base === OFFICIAL_MAINLAND_ORIGIN || !base && /^sk-cp-cn-/i.test(token)) return 'mainland';
  return 'global';
}

function detectRegionName(value: string): 'global' | 'mainland' {
  const normalized = value.trim().toLowerCase();
  return normalized === 'cn' || normalized === 'mainland' || normalized === 'zh'
    ? 'mainland'
    : 'global';
}

async function readLocalCredentials(
  homes: string[] = minimaxDataHomes(),
): Promise<MiniMaxCredentials | null> {
  for (const home of homes) {
    for (const name of ['credentials.json', 'auth.json', 'config.json']) {
      let text: string | null = null;
      try {
        text = await readFile(path.join(home, name), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      try {
        const credentials = parseMiniMaxCredentials(JSON.parse(text));
        if (credentials) return { ...credentials, kind: 'api-key' };
      } catch {
        const credentials = parseMiniMaxCredentials(text);
        if (credentials) return { ...credentials, kind: 'api-key' };
      }
    }
  }
  return null;
}

async function directories(root: string) {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/**
 * Desktop mcode 3.x stores its OAuth login under
 * `auth/<env>/<region>/<client>/auth.json`; each record carries an
 * `accessToken` (the `mmoat_` bearer the account API accepts).
 */
async function readMcodeOAuthCredentials(homes = minimaxDataHomes()): Promise<MiniMaxCredentials | null> {
  let selected: MiniMaxCredentials | null = null;
  for (const home of homes) {
    const authRoot = path.join(home, 'auth');
    for (const envName of await directories(authRoot)) {
      for (const regionName of await directories(path.join(authRoot, envName))) {
        const region = detectRegionName(regionName);
        const base = path.join(authRoot, envName, regionName);
        for (const client of await directories(base)) {
          let root;
          try { root = asRecord(JSON.parse(await readFile(path.join(base, client, 'auth.json'), 'utf8'))); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
          for (const entry of Object.values(asRecord(root?.records) ?? {})) {
            const token = asRecord(entry)?.accessToken;
            if (typeof token !== 'string' || token.trim().length <= 20) continue;
            if (selected && (selected.token !== token.trim() || selected.region !== region)) throw Error('Ambiguous MiniMax account');
            selected = { token: token.trim(), region, kind: 'oauth' };
          }
        }
      }
    }
  }
  return selected;
}

async function readOpenCodeAuth(): Promise<MiniMaxCredentials | null> {
  try {
    const record = asRecord(JSON.parse(await readFile(path.join(openCodeHome(), 'auth.json'), 'utf8')));
    const credentials = parseMiniMaxCredentials(record?.minimax ?? record?.['minimax-code']);
    return credentials ? { ...credentials, kind: 'api-key' } : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function hasCustomMiniMaxConfiguration(env: NodeJS.ProcessEnv): boolean {
  const baseUrl = (env.MINIMAX_CODE_BASE_URL?.trim() || OFFICIAL_GLOBAL_ORIGIN).replace(/\/+$/, '');
  return baseUrl !== OFFICIAL_GLOBAL_ORIGIN && baseUrl !== OFFICIAL_MAINLAND_ORIGIN;
}

function originForRegion(region: 'global' | 'mainland'): string {
  return region === 'mainland' ? OFFICIAL_MAINLAND_ORIGIN : OFFICIAL_GLOBAL_ORIGIN;
}

async function fetchJson(
  url: string,
  token: string,
  method: 'GET' | 'POST' = 'GET',
): Promise<{ ok: boolean; status: number; value: unknown }> {
  const response = await quotaNodeFetch(url, {
    method,
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
    },
    body: method === 'POST' ? '{}' : undefined,
    redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return {
    ok: response.ok,
    status: response.status,
    value: response.ok ? await response.json() : null,
  };
}

function responseAuthFailed(response: { status: number; value: unknown }): boolean {
  return response.status === 401
    || response.status === 403
    || miniMaxResponseAuthFailed(response.value);
}

async function currentAccount(): Promise<MiniMaxCredentials | MiniMaxSubscriptionSnapshot> {
  if (hasCustomMiniMaxConfiguration(process.env)) return unavailable('custom-provider', '自定义模型无法获取配额');
  const homes = minimaxDataHomes();
  const installed = homes.some((home) => existsSync(home));
  let credentials;
  try {
    const local = await readLocalCredentials(homes);
    const oauth = await readMcodeOAuthCredentials(homes);
    if (local && oauth) throw Error('Ambiguous MiniMax account');
    credentials = local ?? oauth ?? await readOpenCodeAuth();
  } catch (error) {
    return (error as Error).message === 'Ambiguous MiniMax account'
      ? unavailable('unsupported-account', '检测到多个 MiniMax 登录，无法确认当前账号')
      : unavailable('access-denied', '无法读取 MiniMax 登录信息，请检查文件和权限');
  }
  if (!credentials) {
    return installed || await findQuotaCli('mcode') || await findQuotaCli('mmx')
      ? unavailable('not-signed-in', '请先登录 MiniMax Code')
      : unavailable('not-installed', '未检测到本机 MiniMax Code');
  }
  return credentials;
}

/** Coding Plan `sk-cp-` keys use the open-platform `token_plan/remains` quota. */
async function fetchQuota(credentials: MiniMaxCredentials): Promise<MiniMaxSubscriptionSnapshot> {
  const origin = originForRegion(credentials.region);
  try {
    const response = await fetchJson(`${origin}/v1/token_plan/remains`, credentials.token);
    if (response.status === 403) return unavailable('access-denied', '此密钥无权查询 MiniMax Token Plan');
    if (responseAuthFailed(response)) {
      return unavailable('expired', 'MiniMax Code 登录已过期，请重新登录');
    }
    if (response.status === 429) {
      return temporaryFailure('MiniMax Code 配额请求过于频繁，请稍后重试');
    }
    if (response.status >= 500) {
      return temporaryFailure('MiniMax 配额服务暂时不可用，请稍后重试');
    }
    if (!response.ok || response.status >= 400) {
      return temporaryFailure('暂时无法读取 MiniMax Code 订阅配额');
    }
    const mapped = mapMiniMaxQuota(response.value);
    if (mapped.limits.length === 0) {
      return temporaryFailure('MiniMax Code 暂未返回可用的订阅配额');
    }
    const snapshot: MiniMaxSubscriptionSnapshot = {
      status: 'ready',
      planLabel: mapped.planLabel,
      region: credentials.region,
      limits: mapped.limits,
      fetchedAt: Math.floor(Date.now() / 1_000),
      stale: false,
      message: null,
    };
    markQuotaIdentity(snapshot, credentials);
    return snapshot;
  } catch {
    return temporaryFailure('网络异常，暂时无法读取 MiniMax Code 配额');
  }
}

/**
 * mcode OAuth logins query the account API instead: membership (Token Plan
 * tier) on the agent host plus `token_plan/remains_percent` for the windows.
 */
async function fetchAccountQuota(credentials: MiniMaxCredentials): Promise<MiniMaxSubscriptionSnapshot> {
  const apiOrigin = originForRegion(credentials.region);
  const agentOrigin = AGENT_API_ORIGINS[credentials.region];
  try {
    const [remains, membership] = await Promise.all([
      fetchJson(`${apiOrigin}/backend/account/token_plan/remains_percent`, credentials.token),
      fetchJson(`${agentOrigin}/matrix/api/v1/commerce/get_membership_info`, credentials.token, 'POST').catch(() => ({ status: 0, value: null })),
    ]);
    if (remains.status === 403) return unavailable('access-denied', '此账号无权查询 MiniMax Token Plan');
    if (responseAuthFailed(remains)) {
      return unavailable('expired', 'MiniMax Code 登录已过期，请重新登录');
    }
    if (remains.status === 429) {
      return temporaryFailure('MiniMax Code 配额请求过于频繁，请稍后重试');
    }
    if (remains.status >= 500) {
      return temporaryFailure('MiniMax 配额服务暂时不可用，请稍后重试');
    }

    const memberRecord = asRecord(membership.value);
    const memberBase = asRecord(memberRecord?.base_resp);
    const memberOk = membership.status >= 200 && membership.status < 300
      && (!memberBase || Number(memberBase.status_code) === 0);
    if (memberOk && memberRecord?.has_token_plan === false) {
      return unavailable('unsupported-plan', '当前 MiniMax 账号未开通 Token Plan 订阅');
    }
    const remainsOk = remains.status >= 200 && remains.status < 300;
    const mapped = mapMiniMaxAccountQuota(
      memberOk ? membership.value : null,
      remainsOk ? remains.value : null,
    );
    if (mapped.limits.length === 0) {
      return temporaryFailure('MiniMax Code 暂未返回可用的订阅配额');
    }
    const snapshot: MiniMaxSubscriptionSnapshot = {
      status: 'ready',
      planLabel: mapped.planLabel,
      region: credentials.region,
      limits: mapped.limits,
      fetchedAt: Math.floor(Date.now() / 1_000),
      stale: false,
      message: null,
    };
    markQuotaIdentity(snapshot, credentials);
    return snapshot;
  } catch {
    return temporaryFailure('网络异常，暂时无法读取 MiniMax Code 配额');
  }
}

/** Read-only MiniMax Code subscription lookup; BYOK and pay-as-you-go keys are filtered. */
export async function readMiniMaxSubscription(
  options: { forceRefresh?: boolean } = {},
): Promise<MiniMaxSubscriptionSnapshot> {
  const credentials = await currentAccount();
  if ('status' in credentials) { cache.clear(); return credentials; }
  const fingerprint = (account: MiniMaxCredentials) => createHash('sha256').update(JSON.stringify(account)).digest('hex');
  const key = fingerprint(credentials);
  const snapshot = await cache(key, () => credentials.kind === 'oauth'
    ? fetchAccountQuota(credentials) : fetchQuota(credentials), options.forceRefresh);
  const current = await currentAccount();
  if ('status' in current) { cache.clear(); return current; }
  if (fingerprint(current) !== key) return temporaryFailure('MiniMax 账号已变化，请刷新额度');
  return snapshot;
}

export {
  readMcodeOAuthCredentials as readMiniMaxMcodeCredentials,
  readOpenCodeAuth as readMiniMaxOpenCodeAuth,
  readLocalCredentials as readMiniMaxLocalCredentials,
};
