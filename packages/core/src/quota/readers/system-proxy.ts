import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Agent, EnvHttpProxyAgent, type Dispatcher } from 'undici';
import { fetchDispatcher } from '../../fetch-dispatcher.mjs';

const execFileAsync = promisify(execFile);
const SYSTEM_PROXY_TTL_MS = 30_000;

export interface SystemProxyConfig {
  httpProxy?: string;
  httpsProxy?: string;
  noProxy?: string;
}

let cachedSystemProxy: { value: SystemProxyConfig | null; expiresAt: number } | null = null;
let systemProxyInFlight: Promise<SystemProxyConfig | null> | null = null;
let directAgent: Agent | undefined;
let envProxyAgent: EnvHttpProxyAgent | undefined;
let systemProxyAgentKey: string | null = null;
let systemProxyAgent: EnvHttpProxyAgent | undefined;

export function hasExplicitEnvProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.http_proxy || env.HTTP_PROXY || env.https_proxy || env.HTTPS_PROXY);
}

export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower.endsWith('.localhost') || lower === '[::1]' || lower === '::1' || lower.startsWith('127.');
}

function normalizeProxyUrl(raw: string, defaultScheme = 'http'): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) return undefined;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `${defaultScheme}://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (!parsed.hostname) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function normalizeNoProxyEntry(entry: string): string[] {
  const trimmed = entry.trim();
  if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) return [];
  if (trimmed === '<local>') return ['localhost', '127.0.0.1', '[::1]'];
  if (trimmed.startsWith('*.')) return [trimmed.slice(1)];
  return [trimmed];
}

export function parseWindowsRegistryProxy(stdout: string): SystemProxyConfig | null {
  const values = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z0-9_]+)\s+REG_[A-Z_]+\s+(.+?)\s*$/);
    if (match) values.set(match[1]!, match[2]!);
  }
  const enabledRaw = values.get('ProxyEnable')?.trim().toLowerCase();
  if (enabledRaw !== '0x1' && enabledRaw !== '1') return null;

  const serverRaw = values.get('ProxyServer')?.trim();
  if (!serverRaw) return null;

  let httpProxy: string | undefined;
  let httpsProxy: string | undefined;
  if (serverRaw.includes('=')) {
    for (const part of serverRaw.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const scheme = part.slice(0, idx).trim().toLowerCase();
      const target = part.slice(idx + 1).trim();
      if (scheme === 'http') httpProxy = normalizeProxyUrl(target);
      else if (scheme === 'https') httpsProxy = normalizeProxyUrl(target);
    }
  } else {
    const url = normalizeProxyUrl(serverRaw);
    if (url) {
      httpProxy = url;
      httpsProxy = url;
    }
  }

  if (!httpProxy && !httpsProxy) return null;
  const overrideRaw = values.get('ProxyOverride') ?? '';
  const noProxyList = overrideRaw.split(';').flatMap(normalizeNoProxyEntry);
  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(noProxyList.length ? { noProxy: [...new Set(noProxyList)].join(',') } : {}),
  };
}

export function parseMacScutilProxy(stdout: string): SystemProxyConfig | null {
  const lines = stdout.split(/\r?\n/);
  const scalar = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;
  for (const line of lines) {
    if (inExceptions) {
      if (/^\s*\}/.test(line)) {
        inExceptions = false;
        continue;
      }
      const item = line.match(/^\s*\d+\s*:\s*(.+?)\s*$/);
      if (item) exceptions.push(...normalizeNoProxyEntry(item[1]!));
      continue;
    }
    if (/^\s*ExceptionsList\s*:\s*<array>\s*\{/.test(line)) {
      inExceptions = true;
      continue;
    }
    const kv = line.match(/^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/);
    if (kv) scalar.set(kv[1]!, kv[2]!);
  }

  let httpProxy: string | undefined;
  let httpsProxy: string | undefined;
  if (scalar.get('HTTPEnable') === '1') {
    const host = scalar.get('HTTPProxy')?.trim();
    const port = Number(scalar.get('HTTPPort'));
    if (host && Number.isInteger(port) && port >= 1 && port <= 65535) {
      httpProxy = normalizeProxyUrl(`${host}:${port}`);
    }
  }
  if (scalar.get('HTTPSEnable') === '1') {
    const host = scalar.get('HTTPSProxy')?.trim();
    const port = Number(scalar.get('HTTPSPort'));
    if (host && Number.isInteger(port) && port >= 1 && port <= 65535) {
      httpsProxy = normalizeProxyUrl(`${host}:${port}`);
    }
  }
  if (!httpProxy && !httpsProxy) return null;
  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(exceptions.length ? { noProxy: [...new Set(exceptions)].join(',') } : {}),
  };
}

async function probeSystemProxy(): Promise<SystemProxyConfig | null> {
  if (process.env.QUOTERN_DISABLE_SYSTEM_PROXY === '1') return null;
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'reg.exe',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { encoding: 'utf8', timeout: 2000, maxBuffer: 64 * 1024, windowsHide: true },
      );
      return parseWindowsRegistryProxy(stdout);
    }
    if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync(
        '/usr/sbin/scutil',
        ['--proxy'],
        { encoding: 'utf8', timeout: 2000, maxBuffer: 64 * 1024 },
      );
      return parseMacScutilProxy(stdout);
    }
  } catch {
    // Fall back to direct connections when system proxy query is unavailable.
  }
  return null;
}

export function invalidateSystemProxyCache(): void {
  cachedSystemProxy = null;
}

export async function resolveSystemProxyConfig(): Promise<SystemProxyConfig | null> {
  if (hasExplicitEnvProxy()) return null;
  const now = Date.now();
  if (cachedSystemProxy && now < cachedSystemProxy.expiresAt) return cachedSystemProxy.value;
  if (systemProxyInFlight) return systemProxyInFlight;
  systemProxyInFlight = probeSystemProxy()
    .then((value) => {
      cachedSystemProxy = { value, expiresAt: Date.now() + SYSTEM_PROXY_TTL_MS };
      return value;
    })
    .finally(() => {
      systemProxyInFlight = null;
    });
  return systemProxyInFlight;
}

export async function resolveProxyDispatcher(input: RequestInfo | URL): Promise<Dispatcher | undefined> {
  const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const hostname = new URL(rawUrl).hostname;
  if (isLoopbackHost(hostname)) {
    if (hasExplicitEnvProxy() || (await resolveSystemProxyConfig()) !== null) {
      return directAgent ??= new Agent();
    }
    return undefined;
  }
  if (hasExplicitEnvProxy()) {
    return envProxyAgent ??= new EnvHttpProxyAgent();
  }
  const sys = await resolveSystemProxyConfig();
  if (!sys) return undefined;
  const key = JSON.stringify(sys);
  if (systemProxyAgent && systemProxyAgentKey === key) return systemProxyAgent;
  const previous = systemProxyAgent;
  systemProxyAgent = new EnvHttpProxyAgent(sys);
  systemProxyAgentKey = key;
  if (previous) void previous.close().catch(() => {});
  return systemProxyAgent;
}

export const proxyAwareFetch: typeof fetch = async (input, init) => {
  const dispatcher = await resolveProxyDispatcher(input);
  return globalThis.fetch(input, dispatcher ? ({ ...init, dispatcher: fetchDispatcher(dispatcher) } as RequestInit) : init);
};
