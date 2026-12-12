import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { copyQuotaIdentity, markQuotaIdentity } from './quota-identity.js';
import { homedir } from 'node:os';
import path from 'node:path';
import { guiCliEnvironment } from './cli-runtime.js';
import {
  mapGrokBilling,
  type GrokSubscriptionSnapshot,
} from '../shared/grok-subscription.js';

const REQUEST_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 60_000;
const MAX_OUTPUT_BYTES = 512 * 1_024;
const METHOD_NOT_FOUND = -32_601;
const CUSTOM_ENV_KEYS = [
  'GROK_API_KEY',
  'XAI_API_KEY',
  'GROK_WS_URL',
  'GROK_WS_ORIGIN',
  'CLI_CHAT_PROXY_BASE_URL',
  'XAI_API_BASE_URL',
] as const;

type GrokRpcFailureKind =
  | 'not-authenticated'
  | 'unsupported-version'
  | 'timeout'
  | 'invalid-response'
  | 'command-failed';

class GrokRpcFailure extends Error {
  constructor(readonly kind: GrokRpcFailureKind) {
    super(kind);
  }
}

interface RpcEnvelope {
  id?: unknown;
  result?: unknown;
  error?: { code?: unknown };
}

let lastSuccess: { key: string; snapshot: GrokSubscriptionSnapshot } | null = null;
let lastCredentialKey: string | null = null;
let cacheGeneration = 0;
let credentialReadSeq = 0;
let latestObservedOrder = 0;
let latestNegativeSnapshot: GrokSubscriptionSnapshot | null = null;
let requestInFlight: { key: string; promise: Promise<GrokSubscriptionSnapshot> } | null = null;
const activeChildren = new Set<ChildProcessWithoutNullStreams>();

function clearGrokCache(negativeSnapshot: GrokSubscriptionSnapshot | null = null): void {
  lastSuccess = null;
  lastCredentialKey = null;
  requestInFlight = null;
  cacheGeneration += 1;
  latestNegativeSnapshot = negativeSnapshot;
}

function grokHomeDirectory(): string {
  const configured = process.env.AI_USAGE_GROK_HOME?.trim() || process.env.GROK_HOME?.trim();
  if (!configured) return path.join(homedir(), '.grok');
  if (configured === '~') return homedir();
  if (configured.startsWith('~/') || configured.startsWith('~\\')) {
    return path.join(homedir(), configured.slice(2));
  }
  return path.resolve(configured);
}

function unavailable(
  status: Exclude<GrokSubscriptionSnapshot['status'], 'ready'>,
  message: string,
): GrokSubscriptionSnapshot {
  return {
    status,
    planLabel: null,
    limits: [],
    fetchedAt: null,
    stale: false,
    message,
  };
}

function staleFallback(expectedKey: string, message: string): GrokSubscriptionSnapshot {
  if (!lastSuccess || lastSuccess.key !== expectedKey) return unavailable('temporarily-unavailable', message);
  return copyQuotaIdentity(lastSuccess.snapshot, { ...lastSuccess.snapshot, stale: true, message });
}

function isConfigured(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== '' && normalized !== '0' && normalized !== 'false';
}

/** API-key and endpoint overrides are not xAI subscription credentials. */
export function hasCustomGrokConfiguration(env: NodeJS.ProcessEnv): boolean {
  return CUSTOM_ENV_KEYS.some((key) => isConfigured(env[key]));
}

function resolveExecutableOnPath(command: string): string | null {
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')
    : [''];
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = path.join(directory, `${command}${extension.toLowerCase()}`);
      if (existsSync(candidate)) return candidate;
      const originalCase = path.join(directory, `${command}${extension}`);
      if (existsSync(originalCase)) return originalCase;
    }
  }
  return null;
}

function resolveGrokCommand(): string | null {
  const override = process.env.GROK_CLI_PATH?.trim();
  if (override && existsSync(override)) return override;
  const executable = process.platform === 'win32' ? 'grok.exe' : 'grok';
  const candidates = [
    path.join(grokHomeDirectory(), 'bin', executable),
    path.join(homedir(), '.local', 'bin', executable),
    ...(process.platform === 'win32'
      ? [path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'grok', executable)]
      : [
          path.join(homedir(), 'Library', 'pnpm', executable),
          path.join(homedir(), '.bun', 'bin', executable),
          '/opt/homebrew/bin/grok',
          '/usr/local/bin/grok',
        ]),
  ];
  return candidates.find((candidate) => candidate && existsSync(candidate))
    ?? resolveExecutableOnPath('grok');
}

function rpcRequest(id: number, method: string, params: Record<string, unknown>): string {
  return `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
}

async function stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.stdin.end();
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM');
    else child.kill();
  } catch {
    child.kill();
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // It exited between the check and the kill.
      }
      resolve();
    }, 1_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function killChildImmediately(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    // The process already exited.
  }
}

/** App-shutdown hook: detached ACP processes must never outlive Desktop. */
export function terminateGrokSubscriptionProcesses(): void {
  for (const child of activeChildren) killChildImmediately(child);
  activeChildren.clear();
}

/** Execute the official Grok Build ACP billing exchange over stdio. */
export async function runGrokBillingRpc(command: string, grokHome: string): Promise<unknown> {
  const child = spawn(command, ['--no-auto-update', 'agent', '--no-leader', 'stdio'], {
    cwd: homedir(),
    detached: process.platform !== 'win32',
    env: {
      ...guiCliEnvironment(),
      GROK_HOME: grokHome,
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      TERM: 'dumb',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  activeChildren.add(child);
  child.once('exit', () => activeChildren.delete(child));
  child.stderr.resume();

  let buffer = '';
  let outputBytes = 0;
  let terminalFailure: GrokRpcFailure | null = null;
  const queued = new Map<number, RpcEnvelope>();
  const waiters = new Map<number, {
    reject: (reason: unknown) => void;
    resolve: (value: RpcEnvelope) => void;
  }>();

  const fail = (failure: GrokRpcFailure) => {
    terminalFailure ??= failure;
    for (const waiter of waiters.values()) waiter.reject(terminalFailure);
    waiters.clear();
  };
  const acceptLine = (line: string) => {
    let envelope: RpcEnvelope;
    try {
      envelope = JSON.parse(line) as RpcEnvelope;
    } catch {
      return;
    }
    if (typeof envelope.id !== 'number') return;
    const waiter = waiters.get(envelope.id);
    if (waiter) {
      waiters.delete(envelope.id);
      waiter.resolve(envelope);
    } else {
      queued.set(envelope.id, envelope);
    }
  };

  child.stdout.on('data', (chunk: Buffer) => {
    if (terminalFailure) return;
    outputBytes += chunk.length;
    if (outputBytes > MAX_OUTPUT_BYTES) {
      fail(new GrokRpcFailure('invalid-response'));
      return;
    }
    buffer += chunk.toString('utf8');
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) acceptLine(line);
      newline = buffer.indexOf('\n');
    }
  });
  child.stdin.on('error', () => fail(new GrokRpcFailure('command-failed')));
  child.once('error', () => fail(new GrokRpcFailure('command-failed')));
  child.once('exit', () => {
    const trailing = buffer.trim();
    if (trailing) acceptLine(trailing);
    fail(new GrokRpcFailure('command-failed'));
  });

  const deadline = Date.now() + REQUEST_TIMEOUT_MS;
  const receive = (id: number): Promise<RpcEnvelope> => {
    const queuedEnvelope = queued.get(id);
    if (queuedEnvelope) {
      queued.delete(id);
      return Promise.resolve(queuedEnvelope);
    }
    if (terminalFailure) return Promise.reject(terminalFailure);
    return new Promise((resolve, reject) => {
      waiters.set(id, { resolve, reject });
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        waiters.delete(id);
        reject(new GrokRpcFailure('timeout'));
        return;
      }
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new GrokRpcFailure('timeout'));
      }, remaining);
      const originalResolve = resolve;
      const originalReject = reject;
      waiters.set(id, {
        resolve: (value) => { clearTimeout(timer); originalResolve(value); },
        reject: (reason) => { clearTimeout(timer); originalReject(reason); },
      });
    });
  };
  const exchange = async (
    id: number,
    method: string,
    params: Record<string, unknown>,
    authentication = false,
  ): Promise<unknown> => {
    child.stdin.write(rpcRequest(id, method, params));
    const envelope = await receive(id);
    if (envelope.error) {
      const code = Number(envelope.error.code);
      if (authentication) throw new GrokRpcFailure('not-authenticated');
      if (code === METHOD_NOT_FOUND) throw new GrokRpcFailure('unsupported-version');
      throw new GrokRpcFailure('command-failed');
    }
    if (!Object.prototype.hasOwnProperty.call(envelope, 'result')) {
      throw new GrokRpcFailure('invalid-response');
    }
    return envelope.result;
  };

  try {
    await exchange(1, 'initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'Quotern', version: '0.1.8' },
    });
    await exchange(2, 'authenticate', {
      methodId: 'cached_token',
      _meta: { headless: true },
    }, true);
    return await exchange(3, '_x.ai/billing', {});
  } finally {
    await stopChild(child);
    activeChildren.delete(child);
  }
}

/** Only collapse token rotations for one unambiguous OAuth scope. */
export function grokCredentialKey(raw: string): string {
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  let store: unknown;
  try { store = JSON.parse(raw); } catch { return hash(raw); }
  if (!store || typeof store !== 'object' || Array.isArray(store)) return hash(raw);
  const entries = Object.entries(store);
  if (entries.length !== 1) return hash(raw);
  const [scope, auth] = entries[0]!;
  if (auth?.auth_mode !== 'oidc' || typeof auth.user_id !== 'string' || !auth.user_id.trim()
    || typeof auth.oidc_issuer !== 'string' || !auth.oidc_issuer || !auth.oidc_client_id
    || scope !== auth.oidc_issuer.replace(/\/+$/, '') + '::' + auth.oidc_client_id) return hash(raw);
  return hash(JSON.stringify(['grok', scope, auth.user_id, auth.principal_type, auth.principal_id, auth.team_id, auth.organization_id]));
}

async function readGrokAuthContent(grokHome: string): Promise<string | null> {
  const override = process.env.GROK_AUTH_PATH?.trim();
  const file = override ? path.resolve(homedir(), override) : path.join(grokHome, 'auth.json');
  try {
    return grokCredentialKey(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function verifyGrokAuth(
  grokHome: string,
  expectedKey: string,
  generation: number,
): Promise<{ ok: true } | { ok: false; snapshot: GrokSubscriptionSnapshot }> {
  if (generation !== cacheGeneration || expectedKey !== lastCredentialKey) {
    return { ok: false, snapshot: unavailable('temporarily-unavailable', 'Grok 账号已变化，请刷新额度') };
  }
  const current = await readGrokAuthContent(grokHome);
  if (generation !== cacheGeneration || expectedKey !== lastCredentialKey) {
    return { ok: false, snapshot: unavailable('temporarily-unavailable', 'Grok 账号已变化，请刷新额度') };
  }
  if (!current) {
    const snap = unavailable('not-signed-in', '请先登录 Grok Build');
    clearGrokCache(snap);
    return { ok: false, snapshot: snap };
  }
  if (current !== expectedKey) {
    clearGrokCache(null);
    return { ok: false, snapshot: unavailable('temporarily-unavailable', 'Grok 账号已变化，请刷新额度') };
  }
  return { ok: true };
}

async function fetchFreshGrokSubscription(
  command: string,
  grokHome: string,
  key: string,
  generation: number,
): Promise<GrokSubscriptionSnapshot> {
  try {
    const billing = await runGrokBillingRpc(command, grokHome);
    const verified = await verifyGrokAuth(grokHome, key, generation);
    if (!verified.ok) return verified.snapshot;
    const mapped = mapGrokBilling(billing);
    if (mapped.limits.length === 0) {
      return staleFallback(key, 'Grok 暂未返回可用的订阅配额');
    }
    const snapshot: GrokSubscriptionSnapshot = {
      status: 'ready',
      ...mapped,
      fetchedAt: Math.floor(Date.now() / 1_000),
      stale: false,
      message: null,
    };
    markQuotaIdentity(snapshot, key);
    if (generation === cacheGeneration && key === lastCredentialKey) {
      lastSuccess = { key, snapshot };
    }
    return snapshot;
  } catch (error) {
    const verified = await verifyGrokAuth(grokHome, key, generation);
    if (!verified.ok) return verified.snapshot;
    if (error instanceof GrokRpcFailure) {
      if (error.kind === 'not-authenticated') {
        if (generation === cacheGeneration && key === lastCredentialKey) lastSuccess = null;
        return unavailable('not-signed-in', '请先登录 Grok Build');
      }
      if (error.kind === 'unsupported-version') {
        if (generation === cacheGeneration && key === lastCredentialKey) lastSuccess = null;
        return unavailable('unsupported-version', '请升级 Grok Build CLI');
      }
    }
    return staleFallback(key, '暂时无法读取 Grok 订阅配额');
  }
}

function recordNegativeGrokRead(
  readOrder: number,
  snapshot: GrokSubscriptionSnapshot,
): GrokSubscriptionSnapshot {
  if (readOrder >= latestObservedOrder) {
    latestObservedOrder = readOrder;
    clearGrokCache(snapshot);
    return snapshot;
  }
  return lastCredentialKey === null
    ? (latestNegativeSnapshot ?? snapshot)
    : unavailable('temporarily-unavailable', 'Grok 账号已变化，请刷新额度');
}

export async function readGrokSubscription(
  options: { forceRefresh?: boolean } = {},
): Promise<GrokSubscriptionSnapshot> {
  const readOrder = ++credentialReadSeq;
  if (hasCustomGrokConfiguration(process.env)) {
    return recordNegativeGrokRead(readOrder, unavailable('custom-provider', '自定义模型无法获取配额'));
  }
  const grokHome = grokHomeDirectory();
  const command = resolveGrokCommand();
  if (!command) {
    return recordNegativeGrokRead(readOrder, unavailable('not-installed', '未检测到本机 Grok Build CLI'));
  }
  const auth = await readGrokAuthContent(grokHome);
  if (!auth) {
    return recordNegativeGrokRead(readOrder, unavailable('not-signed-in', '请先登录 Grok Build'));
  }
  if (readOrder < latestObservedOrder) {
    if (lastCredentialKey === null) {
      return latestNegativeSnapshot ?? unavailable('not-signed-in', '请先登录 Grok Build');
    }
    if (auth !== lastCredentialKey) {
      return unavailable('temporarily-unavailable', 'Grok 账号已变化，请刷新额度');
    }
  } else {
    latestObservedOrder = readOrder;
    latestNegativeSnapshot = null;
    if (auth !== lastCredentialKey) {
      lastSuccess = null;
      requestInFlight = null;
      lastCredentialKey = auth;
      cacheGeneration += 1;
    }
  }
  const cached = lastSuccess && lastSuccess.key === auth ? lastSuccess.snapshot : null;
  const cacheAge = cached?.fetchedAt
    ? Date.now() - cached.fetchedAt * 1_000
    : Number.POSITIVE_INFINITY;
  if (!options.forceRefresh && cached && cacheAge <= CACHE_TTL_MS) return cached;
  if (requestInFlight && requestInFlight.key === auth && !options.forceRefresh) return requestInFlight.promise;
  if (requestInFlight && requestInFlight.key === auth && options.forceRefresh) {
    await requestInFlight.promise.catch(() => {});
  }
  if (lastCredentialKey === null) {
    return latestNegativeSnapshot ?? unavailable('not-signed-in', '请先登录 Grok Build');
  }
  if (auth !== lastCredentialKey) {
    return unavailable('temporarily-unavailable', 'Grok 账号已变化，请刷新额度');
  }
  const generation = cacheGeneration;
  const pending = fetchFreshGrokSubscription(command, grokHome, auth, generation);
  requestInFlight = { key: auth, promise: pending };
  try {
    return await pending;
  } finally {
    if (requestInFlight?.promise === pending) requestInFlight = null;
  }
}
