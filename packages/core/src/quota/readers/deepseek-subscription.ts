import { quotaNodeFetch } from './quota-fetch-state.js';
import { createHash } from 'node:crypto';
import { createSubscriptionCache } from './subscription-cache.js';
import { openCodeHome } from './opencode-subscription.js';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { markQuotaIdentity } from './quota-identity.js';
import {
  mapDeepSeekBalance,
  type DeepSeekSubscriptionSnapshot,
} from '../shared/deepseek-subscription.js';

const REQUEST_TIMEOUT_MS = 10_000;
const cache = createSubscriptionCache<DeepSeekSubscriptionSnapshot>();
const OFFICIAL_HOSTS = new Set(['https://api.deepseek.com', 'https://api.deepseek.com/v1']);

interface DeepSeekCredentials {
  token: string;
}

function expandHome(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir(), value.slice(2));
  return path.resolve(value);
}

function deepseekHome(): string {
  const configured = process.env.DEEPSEEK_HOME?.trim();
  return configured ? expandHome(configured) : path.join(homedir(), '.deepseek');
}

function unavailable(
  status: Exclude<DeepSeekSubscriptionSnapshot['status'], 'ready'>,
  message: string,
): DeepSeekSubscriptionSnapshot {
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

export function parseDeepSeekCredentials(value: unknown): DeepSeekCredentials | null {
  const root = typeof value === 'string'
    ? (() => { try { return JSON.parse(value) as unknown; } catch { return null; } })()
    : value;
  const record = asRecord(root);
  if (!record || (record.type != null && record.type !== 'api')) return null;
  const candidates = [
    record.api_key,
    record.apiKey,
    record.type === 'api' ? record.key : null,
    ...[record.token, asRecord(record.auth)?.token].filter(token => typeof token === 'string' && token.startsWith('sk-')),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 12 && !/\s/.test(candidate.trim())) {
      return { token: candidate.trim() };
    }
  }
  return null;
}

async function readLocalCredentials(): Promise<DeepSeekCredentials | null> {
  const home = deepseekHome();
  const candidates = [
    path.join(home, 'credentials.json'),
    path.join(home, 'auth.json'),
  ];
  for (const candidate of candidates) {
    try {
      const credentials = parseDeepSeekCredentials(JSON.parse(await readFile(candidate, 'utf8')));
      if (credentials) return credentials;
      throw Error('Unsupported DeepSeek credentials');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return null;
}

async function readOpenCodeAuth(): Promise<DeepSeekCredentials | null> {
  const authPath = path.join(openCodeHome(), 'auth.json');
  try {
    const text = await readFile(authPath, 'utf8');
    const root = JSON.parse(text) as unknown;
    const record = asRecord(root);
    return parseDeepSeekCredentials(record?.deepseek ?? record?.['deepseek-code']);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function hasCustomDeepSeekConfiguration(env: NodeJS.ProcessEnv): boolean {
  const baseUrl = env.DEEPSEEK_BASE_URL?.trim().replace(/\/+$/, '') ?? '';
  return Boolean(baseUrl) && !OFFICIAL_HOSTS.has(baseUrl);
}

export async function queryDeepSeekBalance(token: string): Promise<DeepSeekSubscriptionSnapshot> {
  const failed = (message: string) => markQuotaIdentity(unavailable('temporarily-unavailable', message), token);
  try {
    const response = await quotaNodeFetch('https://api.deepseek.com/user/balance', {
      headers: { Accept: 'application/json', Authorization: 'Bearer ' + token },
      redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 401) return unavailable('expired', 'DeepSeek API 密钥无效，请重新连接');
    if (response.status === 403) return unavailable('access-denied', '此密钥无权查询 DeepSeek API 余额');
    if (response.status === 429) return failed('DeepSeek 余额请求过于频繁，请稍后重试');
    if (!response.ok) return failed('暂时无法读取 DeepSeek API 余额');
    const body = asRecord(await response.json());
    const mapped = mapDeepSeekBalance(body);
    if (typeof body?.is_available !== 'boolean' || !Array.isArray(body.balance_infos) || !mapped.limits.length) {
      return failed('DeepSeek 未返回有效的 API 余额');
    }
    return markQuotaIdentity<DeepSeekSubscriptionSnapshot>({
      status: 'ready', ...mapped, fetchedAt: Math.floor(Date.now() / 1000), stale: false,
      message: body.is_available ? null : 'DeepSeek 当前余额不可用于 API 调用',
    }, token);
  } catch { return failed('网络异常或响应无效，暂时无法读取 DeepSeek 余额'); }
}

async function currentCredentials(): Promise<DeepSeekCredentials | DeepSeekSubscriptionSnapshot> {
  if (hasCustomDeepSeekConfiguration(process.env)) return unavailable('custom-provider', '自定义服务无法查询 DeepSeek API 余额');
  try {
    const token = process.env.DEEPSEEK_API_KEY?.trim();
    if (token) return { token };
    return await readLocalCredentials() ?? await readOpenCodeAuth()
      ?? unavailable('authorization-required', '未找到 DeepSeek API 密钥，Harness 登录与 API 余额授权独立');
  } catch (error) {
    return error instanceof SyntaxError || (error as Error).message === 'Unsupported DeepSeek credentials'
      ? unavailable('access-denied', '无法识别本地 DeepSeek API 密钥配置')
      : unavailable('access-denied', '无法读取 DeepSeek 密钥，请检查文件权限');
  }
}

export async function readDeepSeekSubscription(options: { forceRefresh?: boolean } = {}): Promise<DeepSeekSubscriptionSnapshot> {
  const credentials = await currentCredentials();
  if ('status' in credentials) { cache.clear(); return credentials; }
  const key = createHash('sha256').update(credentials.token).digest('hex');
  const snapshot = await cache(key, () => queryDeepSeekBalance(credentials.token), options.forceRefresh);
  const current = await currentCredentials();
  if ('status' in current) { cache.clear(); return current; }
  if (current.token !== credentials.token) return unavailable('temporarily-unavailable', 'DeepSeek 密钥已变化，请刷新余额');
  return snapshot;
}

export { readLocalCredentials as readDeepSeekLocalCredentials, readOpenCodeAuth as readDeepSeekOpenCodeAuth };
