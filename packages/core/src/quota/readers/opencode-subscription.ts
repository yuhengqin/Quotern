import { findQuotaCli, hasDesktopApp } from './cli-runtime.js';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { opencodeDataDir } from '../../paths.js';
import { quotaNodeFetch } from './quota-fetch-state.js';
import { markQuotaIdentity } from './quota-identity.js';
import { createSubscriptionCache } from './subscription-cache.js';
import {
  mapOpenCodeUsage,
  type OpenCodeSubscriptionSnapshot,
} from '../shared/opencode-subscription.js';

const REQUEST_TIMEOUT_MS = 10_000;
const cache = createSubscriptionCache<OpenCodeSubscriptionSnapshot>();
const OFFICIAL_HOSTS = new Set([
  'https://opencode.ai',
  'https://api.opencode.ai',
]);

interface OpenCodeCredentials {
  token: string;
}

export function openCodeHome(): string {
  const primary = opencodeDataDir();
  if (process.env.OPENCODE_HOME?.trim() || process.env.XDG_DATA_HOME?.trim() || existsSync(path.join(primary, 'auth.json'))) return primary;
  const legacy = process.platform === 'darwin'
    ? path.join(homedir(), 'Library', 'Application Support', 'opencode')
    : process.platform === 'win32' ? path.join(process.env.APPDATA?.trim() || path.join(homedir(), 'AppData', 'Roaming'), 'opencode') : null;
  return legacy && existsSync(path.join(legacy, 'auth.json')) ? legacy : primary;
}

function unavailable(
  status: Exclude<OpenCodeSubscriptionSnapshot['status'], 'ready'>,
  message: string,
): OpenCodeSubscriptionSnapshot {
  return {
    status,
    planLabel: null,
    limits: [],
    fetchedAt: null,
    stale: false,
    message,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function parseOpenCodeCredentials(value: unknown): OpenCodeCredentials | null {
  const root = typeof value === 'string'
    ? (() => { try { return JSON.parse(value) as unknown; } catch { return null; } })()
    : value;
  const record = asRecord(root);
  if (!record) return null;
  // Never pick a generic BYOK key, a Zen key or a different provider's credential.
  const official = asRecord(record['opencode-go']);
  const legacy = asRecord(record.go);
  const token = Object.hasOwn(record, 'opencode-go')
    ? (official?.type === 'api' ? official.key : null)
    : legacy?.token ?? legacy?.apiKey ?? legacy?.api_key;
  return typeof token === 'string' && token.trim().length > 12 ? { token: token.trim() } : null;
}

export function hasCustomOpenCodeConfiguration(env: NodeJS.ProcessEnv): boolean {
  const baseUrl = env.OPENCODE_BASE_URL?.trim().replace(/\/+$/, '') ?? '';
  if (!baseUrl) return false;
  try {
    return !OFFICIAL_HOSTS.has(new URL(baseUrl).origin);
  } catch {
    return true;
  }
}

async function fetchUsage(token: string): Promise<{ ok: boolean; status: number; value: unknown }> {
  const response = await quotaNodeFetch('https://opencode.ai/inference/go/v1/usage', {
    method: 'GET', headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), redirect: 'error',
  });
  return {
    ok: response.ok,
    status: response.status,
    value: response.ok ? await response.json() : response.status === 403 ? await response.json().catch(() => null) : null,
  };
}

export async function fetchFreshOpenCodeSubscription(credentials: OpenCodeCredentials): Promise<OpenCodeSubscriptionSnapshot> {
  const failed = (message: string) => unavailable('temporarily-unavailable', message);
  try {
    const response = await fetchUsage(credentials.token);
    if (response.status === 403) {
      const error = asRecord(asRecord(response.value)?.error);
      if (error?.type === 'EntitlementError' && error.message === 'OpenCode Go subscription required.') {
        return unavailable('unsupported-plan', '此工作区未开通 OpenCode Go 订阅');
      }
      return unavailable('access-denied', '此密钥无法查询 OpenCode Go 订阅额度');
    }
    if (response.status === 401) {
      return unavailable('expired', 'OpenCode Go 登录已过期，请重新登录');
    }
    if (response.status === 429) {
      return failed('OpenCode Go 配额请求过于频繁，请稍后重试');
    }
    if (response.status >= 500) {
      return failed('OpenCode Go 配额服务暂时不可用，请稍后重试');
    }
    if (!response.ok || response.status >= 400) {
      return failed('暂时无法读取 OpenCode Go 订阅配额');
    }
    const mapped = mapOpenCodeUsage(response.value);
    if (mapped.limits.length === 0) {
      return failed('OpenCode Go 暂未返回可用的订阅配额');
    }
    const snapshot: OpenCodeSubscriptionSnapshot = {
      status: 'ready',
      planLabel: mapped.planLabel,
      limits: mapped.limits,
      fetchedAt: Math.floor(Date.now() / 1_000),
      stale: false,
      message: null,
    };
    markQuotaIdentity(snapshot, credentials);
    return snapshot;
  } catch {
    return failed('网络异常，暂时无法读取 OpenCode Go 配额');
  }
}

async function readOpenCodeAuth(): Promise<OpenCodeCredentials | OpenCodeSubscriptionSnapshot> {
  if (hasCustomOpenCodeConfiguration(process.env)) {
    return unavailable('custom-provider', '自定义模型无法获取配额');
  }
  const home = openCodeHome();
  if (!existsSync(home) && !await findQuotaCli('opencode', undefined, [path.join(homedir(), '.opencode', 'bin')]) && !await hasDesktopApp('OpenCode')) return unavailable('not-installed', '未检测到本机 OpenCode');
  try {
    return parseOpenCodeCredentials(await readFile(path.join(home, 'auth.json'), 'utf8'))
      ?? unavailable('not-signed-in', '请先登录 OpenCode Go');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return unavailable('not-signed-in', '请先登录 OpenCode Go');
    return unavailable('access-denied', '无法读取 OpenCode 登录信息，请检查文件权限');
  }
}

/** Read-only OpenCode Go subscription lookup; Zen pay-as-you-go is excluded. */
export async function readOpenCodeSubscription(
  options: { forceRefresh?: boolean } = {},
): Promise<OpenCodeSubscriptionSnapshot> {
  const credentials = await readOpenCodeAuth();
  if ('status' in credentials) {
    cache.clear();
    return credentials;
  }
  const key = createHash('sha256').update(credentials.token).digest('hex');
  const snapshot = await cache(key, () => fetchFreshOpenCodeSubscription(credentials), options.forceRefresh);
  const current = await readOpenCodeAuth();
  if ('status' in current) {
    cache.clear();
    return current;
  }
  if (current.token !== credentials.token) return unavailable('temporarily-unavailable', 'OpenCode Go 账号已变化，请刷新额度');
  return snapshot;
}
