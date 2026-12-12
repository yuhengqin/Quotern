import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lock } from 'proper-lockfile';
import { writeFileAtomicReplacing } from './atomic-file.js';
import { withDataTransaction } from './data-transaction.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { resolveDataDir } from './paths.js';
import { isCurrentProcessStart, readCurrentProcessStart, readProcessIdentity, resetAsyncProcessIdentityCache } from './runtime-process-async.js';

/** Who holds exclusive sync/upload ownership in `tud.pid`. */
export type RuntimeKind = 'cli' | 'desktop';

export interface RuntimeOwner {
  pid: number;
  kind: RuntimeKind;
  /**
   * Process start stamp from `ps` / Win32 CreationDate when the pid file was
   * written. Detects PID reuse after the original owner exited.
   */
  startedAt?: string;
  /** Public launch identifier, separate from the private sync channel. */
  instance?: string;
  directory?: string;
}

export function pidFilePath(dataDir = resolveDataDir()): string {
  return join(dataDir, 'tud.pid');
}

export function runtimeKindLabel(kind: RuntimeKind): string {
  return kind === 'desktop' ? '桌面端' : 'CLI';
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: process exists but we cannot signal it.
    return Boolean(
      err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'EPERM',
    );
  }
}

function isRuntimeKind(value: unknown): value is RuntimeKind {
  return value === 'cli' || value === 'desktop';
}

function collapseWs(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function execPsField(pid: number, column: 'lstart=' | 'args='): string | null {
  try {
    const out = execFileSync('ps', ['-ww', '-p', String(pid), '-o', column], {
      encoding: 'utf-8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // launchd/GUI jobs often have no LANG; keep the stamp comparable
      // between the daemon and `quotern service start`.
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
    });
    const text = collapseWs(out);
    return text || null;
  } catch {
    return null;
  }
}

function execWinPowerShell(pid: number, field: 'CreationDate' | 'CommandLine'): string | null {
  // Round-trip ('o') so the stamp is culture-invariant: `isStillSameRuntimeProcess`
  // compares two reads for equality, and the default DateTime rendering follows
  // the machine locale.
  const select =
    field === 'CreationDate'
      ? "if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') }"
      : '$p.CommandLine';
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; ${select}`,
      ],
      {
        encoding: 'utf-8',
        // A cold PowerShell start is slow on a loaded machine; a probe that
        // times out reads as "process not inspectable" and drops the owner.
        timeout: 20_000,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    return collapseWs(out) || null;
  } catch {
    return null;
  }
}

function execWinWmic(pid: number, field: 'CreationDate' | 'CommandLine'): string | null {
  try {
    const out = execFileSync(
      'wmic',
      ['process', 'where', `ProcessId=${pid}`, 'get', field, '/value'],
      {
        encoding: 'utf-8',
        timeout: 3_000,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const matched = new RegExp(`${field}=(.*)`).exec(out);
    const text = collapseWs(matched?.[1] ?? '');
    return text || null;
  } catch {
    return null;
  }
}

/**
 * Both fields are fixed for the life of a pid, but reading them costs a process
 * spawn on Windows and one claim probes three times in a row (owner check, then
 * the write). Cache successes only, and briefly: `startedAt` exists to catch a
 * reused pid, so a long-lived entry would defeat the very check it feeds.
 */
const WIN_FIELD_CACHE_TTL_MS = 2_000;
const winFieldCache = new Map<string, { value: string; readAt: number }>();

/** Test seam. */
export function resetProcessFieldCache(): void {
  winFieldCache.clear();
  resetAsyncProcessIdentityCache();
}

/**
 * Read one Win32_Process field.
 *
 * PowerShell first: `wmic` is a deprecated Feature-on-Demand and is simply
 * absent on current Windows 11 / Server 2025 (verified on build 26100, where
 * `Get-Command wmic` finds nothing). When it goes missing this returned null
 * for every process, which made `isStillSameRuntimeProcess` reject every
 * recorded owner — so no CLI or Desktop instance was ever recognised as the
 * runtime owner and each one claimed the role for itself.
 *
 * `wmic` stays as a fallback for hosts where PowerShell is locked down.
 */
function execWinProcessField(pid: number, field: 'CreationDate' | 'CommandLine'): string | null {
  const key = `${pid}|${field}`;
  const cached = winFieldCache.get(key);
  if (cached && Date.now() - cached.readAt < WIN_FIELD_CACHE_TTL_MS) return cached.value;
  const value = execWinPowerShell(pid, field) ?? execWinWmic(pid, field);
  if (value) winFieldCache.set(key, { value, readAt: Date.now() });
  return value;
}

/** Stable start stamp for `pid`, or null when the process cannot be inspected. */
export function readProcessStart(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'win32') return execWinProcessField(pid, 'CreationDate');
  return execPsField(pid, 'lstart=');
}

/** Command line for `pid`, or null when the process cannot be inspected. */
export function readProcessArgs(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'win32') return execWinProcessField(pid, 'CommandLine');
  return execPsField(pid, 'args=');
}

/**
 * IDE / editor side processes that often embed the workspace folder name.
 * Brand lists are endless; rely on shared shapes instead.
 * Primary safety is still looksLikeDesktopRuntime / looksLikeCliRuntime —
 * this is only a belt-and-suspenders deny list.
 */
function looksLikeIdeHelperProcess(lower: string): boolean {
  // VS Code-family: mac titles use "extension-host"; Linux flags use extensionHost.
  if (lower.includes('extension-host') || lower.includes('extensionhost')) {
    return true;
  }
  // Electron editor helpers: "Cursor Helper", "Code Helper", "Trae Helper", …
  return /\bhelper\b/.test(lower);
}

/** Packaged / monorepo desktop — never a bare repository folder. */
function looksLikeDesktopRuntime(lower: string): boolean {
  const path = lower.replace(/\\/g, '/');
  if (path.includes('/node_modules/quotern-desktop/out/main/')) return true;
  if (path.endsWith('/quotern.app/contents/macos/quotern')) return true;
  if (/(?:^|\/)quotern(?:[.-]portable)?\.(?:exe|appimage)$/.test(path)) return true;
  // Monorepo Electron main (posix or win separators, normalized above).
  if (path.includes('electron') && path.includes('apps/desktop')) return true;
  return false;
}

/** Global CLI (`quotern` / quotern.js). */
function looksLikeCliRuntime(lower: string): boolean {
  const path = lower.replace(/\\/g, '/');
  if (/(?:^|\/)quotern\.js$/.test(path)) return true;
  if (/(?:^|[\/\s])node(?:\.exe)? quotern\.js$/.test(path)) return true;
  if (/^quotern(?:\.cmd)?(?:\s|$)/.test(path)) return true;
  if (/\/quotern\.cmd(?:\s|$)/.test(path) || /\/bin\/quotern(?:\s|$)/.test(path)) return true;
  // A bare workspace path ending in /quotern is not a CLI process.
  return false;
}

/** ps may omit quotes around paths with spaces; keep known executable/script shapes. */
function readLaunchToken(command: string, script = false): { value: string; rest: string } | null {
  const text = command.trimStart();
  if (!text) return null;
  if (text[0] === '"' || text[0] === "'") {
    const end = text.indexOf(text[0], 1);
    if (end < 0) return null;
    return { value: text.slice(1, end), rest: text.slice(end + 1) };
  }
  if (script) {
    // Preserve the known unquoted macOS global-install path. Do not consume
    // arbitrary whitespace: it may separate the entry from unrelated file arguments.
    const macScriptPath = /^[^\s]*\/library\/application support\/[^\s]*\.[cm]?js(?=\s|$)/.exec(text);
    const match = macScriptPath ?? /^\S+/.exec(text);
    return match ? { value: match[0], rest: text.slice(match[0].length) } : null;
  }
  const windowsExecutable = /^[a-z]:\/[^\r\n]*?\.(?:exe|cmd)(?=\s|$)/.exec(text);
  const macExecutable = /^[^\s]*\/quotern\.app\/contents\/macos\/quotern(?=\s|$)/.exec(text);
  const macNodeExecutable = /^[^\s]*\/library\/application support\/[^\s]*\/node(?=\s|$)/.exec(text);
  const macEmbeddedNode = /^\/applications\/(?:[^\s]|\s+(?!\/))+?\.app\/contents\/resources\/node\/quotern-node(?=\s|$)/.exec(text);
  const match = windowsExecutable ?? macExecutable ?? macNodeExecutable ?? macEmbeddedNode ?? /^\S+/.exec(text);
  if (!match) return null;
  return { value: match[0], rest: text.slice(match[0].length) };
}

/** The embedded executable and its first script together identify the Tauri owner. */
function looksLikeEmbeddedDesktopRuntime(args: string): boolean {
  const executable = readLaunchToken(args.toLowerCase().replace(/\\/g, '/'));
  if (!executable || !/(?:^|\/)quotern-node(?:\.exe)?$/.test(executable.value)) return false;

  const text = executable.rest.trimStart();
  // For an unquoted installed path with spaces, the bundled script is next to
  // the executable. Matching that exact path avoids consuming later arguments.
  const bundledScript = `${executable.value.slice(0, executable.value.lastIndexOf('/') + 1)}quotern-desktop-runtime.cjs`;
  const entry = readLaunchToken(text, true);
  const script = text.startsWith(bundledScript) && /^(?:\s|$)/.test(text.slice(bundledScript.length))
    ? bundledScript
    : entry?.value;
  return Boolean(script && /^(?:\/|[a-z]:\/)/.test(script)
    && /(?:\/apps\/desktop\/out\/sidecar|\/node)\/quotern-desktop-runtime\.cjs$/.test(script));
}

/** Only inspect the executable and a Node/Electron entry, never arbitrary file arguments. */
function runtimeLaunchCommand(args: string): string {
  const executable = readLaunchToken(args.toLowerCase().replace(/\\/g, '/'));
  if (!executable) return '';
  const name = executable.value.slice(executable.value.lastIndexOf('/') + 1);
  if (!/^(?:node|electron)(?:\.exe)?$/.test(name)) return executable.value;
  const entry = readLaunchToken(executable.rest, true);
  // Ambiguous Node flags (-e, --require, etc.) are not proof of a runtime entry.
  return entry && !entry.value.startsWith('-')
    ? [executable.value, entry.value].join(' ')
    : executable.value;
}

export function argsMatchRuntimeKind(args: string, kind: RuntimeKind): boolean {
  const executable = readLaunchToken(args.toLowerCase().replace(/\\/g, '/'));
  if (executable && /(?:^|\/)quotern-node(?:\.exe)?$/.test(executable.value)) {
    return kind === 'desktop' && looksLikeEmbeddedDesktopRuntime(args);
  }
  const lower = runtimeLaunchCommand(args);
  if (kind === 'desktop') {
    // Dev servers are siblings of Electron under electron-vite; never treat them
    // as a desktop runtime to evict.
    if (lower.includes('electron-vite') || lower.includes('vite.js')) return false;
    // IDE helpers put the workspace folder name in the
    // process title. A bare repo-name match would SIGKILL Cursor / VS Code /
    // Trae extension hosts when Desktop evicts stale runtimes.
    if (looksLikeIdeHelperProcess(lower)) return false;
    return looksLikeDesktopRuntime(lower);
  }
  if (
    lower.includes('quotern-desktop') ||
    lower.includes('quotern-core') ||
    lower.includes('quotern-dashboard') ||
    lower.includes('/quotern.app/') ||
    /\bquotern(?:[.-]portable)?\.(?:exe|appimage)\b/.test(lower) ||
    lower.includes('electron-vite') ||
    looksLikeIdeHelperProcess(lower)
  ) {
    return false;
  }
  return looksLikeCliRuntime(lower);
}

/**
 * True when `owner.pid` is still the process that wrote the pid file.
 * Legacy records without `startedAt` must look like CLI/desktop; a reused PID
 * of an unrelated process is treated as stale.
 */
export function isStillSameRuntimeProcess(owner: RuntimeOwner): boolean {
  if (!isPidAlive(owner.pid)) return false;

  const args = readProcessArgs(owner.pid);
  return matchesRuntimeOwner(owner, args, owner.startedAt ? readProcessStart(owner.pid) : null);
}

function matchesRuntimeOwner(owner: RuntimeOwner, args: string | null, start: string | null): boolean {
  const looksLikeRuntime = Boolean(args && argsMatchRuntimeKind(args, owner.kind));

  if (owner.startedAt) {
    if (start && start === owner.startedAt) return true;
    // Locale/format noise can make `ps -o lstart=` differ across processes.
    // Only treat a mismatch as PID reuse when the command line is missing or
    // does not look like CLI/desktop.
    if (start && start !== owner.startedAt) return looksLikeRuntime;
    // Could not re-read start time; keep the owner only if the command still
    // looks like the claimed runtime.
  }

  if (!args) {
    // Legacy / unreadable: do not treat a live unrelated PID as our desktop.
    return Boolean(owner.startedAt);
  }
  return looksLikeRuntime;
}

async function isStillSameRuntimeProcessAsync(owner: RuntimeOwner): Promise<boolean> {
  if (!isPidAlive(owner.pid)) return false;
  if (owner.pid === process.pid && isCurrentProcessStart(owner.startedAt)) return true;
  const identity = await readProcessIdentity(owner.pid);
  return matchesRuntimeOwner(owner, identity.args, identity.startedAt);
}

/** Parse pid file: JSON `{pid,kind,startedAt?}` or legacy plain integer (treated as CLI). */
export function parseRuntimeOwner(raw: string): RuntimeOwner | null {
  const text = raw.trim();
  if (!text) return null;

  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as {
        pid?: unknown;
        kind?: unknown;
        startedAt?: unknown;
        instance?: unknown;
        directory?: unknown;
      };
      const pid = Number(parsed.pid);
      if (!Number.isInteger(pid) || pid <= 0 || !isRuntimeKind(parsed.kind)) {
        return null;
      }
      const startedAt =
        typeof parsed.startedAt === 'string' && parsed.startedAt.trim()
          ? parsed.startedAt.trim()
          : undefined;
      const owner: RuntimeOwner = { pid, kind: parsed.kind, ...(startedAt ? { startedAt } : {}) };
      if (typeof parsed.instance === 'string' && typeof parsed.directory === 'string') {
        owner.instance = parsed.instance;
        owner.directory = parsed.directory;
      }
      return owner;
    } catch {
      return null;
    }
  }

  const pid = Number(text);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  // Legacy plain-pid files were written by CLI before kind existed.
  return { pid, kind: 'cli' };
}

async function ownerDirectory(dataDir: string, owner: RuntimeOwner): Promise<string> {
  return createHash('sha256').update(JSON.stringify([
    await realpath(dataDir), owner.pid, owner.kind, owner.startedAt, owner.instance,
  ])).digest('hex');
}

export async function readRuntimeOwner(
  dataDir = resolveDataDir(),
): Promise<RuntimeOwner | null> {
  const path = pidFilePath(dataDir);
  if (!existsSync(path)) return null;
  try {
    const raw = await readFile(path, 'utf8');
    const owner = parseRuntimeOwner(raw);
    if (owner?.instance && owner.directory !== await ownerDirectory(dataDir, owner)) return null;
    return owner;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  }
}

/** Pid-only helper; use `readRuntimeOwner` when `kind` is needed. */
export async function readPid(
  dataDir = resolveDataDir(),
): Promise<number | null> {
  return (await readRuntimeOwner(dataDir))?.pid ?? null;
}

async function withOwnerLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(dir, { recursive: true });
  const release = await lock(join(dir, '.runtime-owner'), {
    realpath: false, stale: 10_000, retries: { retries: 150, minTimeout: 80, maxTimeout: 80, factor: 1 },
  });
  try { return await fn(); } finally { await release(); }
}

export async function writeRuntimeOwner(owner: RuntimeOwner, dataDir = resolveDataDir()): Promise<void> {
  await withOwnerLock(dataDir, () => writeOwnerUnlocked(owner, dataDir));
}

async function writeOwnerUnlocked(
  owner: RuntimeOwner,
  dataDir = resolveDataDir(),
): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  const startedAt = owner.startedAt ?? (owner.pid === process.pid
    ? await readCurrentProcessStart()
    : (await readProcessIdentity(owner.pid)).startedAt) ?? undefined;
  const record: RuntimeOwner = { pid: owner.pid, kind: owner.kind, ...(startedAt ? { startedAt } : {}) };
  if (owner.pid === process.pid) {
    record.instance = randomUUID();
    record.directory = await ownerDirectory(dataDir, record);
  }
  const payload = JSON.stringify(record);
  await writeFileAtomicReplacing(pidFilePath(dataDir), `${payload}\n`);
}

/** Write owner record; defaults `kind` to `cli` for callers that only pass a pid. */
export async function writePid(
  pid: number,
  dataDir = resolveDataDir(),
  kind: RuntimeKind = 'cli',
): Promise<void> {
  await writeRuntimeOwner({ pid, kind }, dataDir);
}

async function removeOwnerUnlocked(dir: string): Promise<void> {
  try { await unlink(pidFilePath(dir)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

export async function clearPid(dir = resolveDataDir(), expected?: RuntimeOwner | null): Promise<void> {
  await withOwnerLock(dir, async () => {
    if (expected !== undefined && JSON.stringify(await readRuntimeOwner(dir)) !== JSON.stringify(expected)) return;
    await removeOwnerUnlocked(dir);
  });
}

export async function getRunningOwner(dataDir = resolveDataDir()): Promise<RuntimeOwner | null> {
  const owner = await readRuntimeOwner(dataDir);
  if (!owner || await isStillSameRuntimeProcessAsync(owner)) return owner;
  await clearPid(dataDir, owner);
  return getRunningOwner(dataDir);
}

/** Pid-only helper; use `getRunningOwner` when `kind` is needed. */
export async function getRunningPid(
  dataDir = resolveDataDir(),
): Promise<number | null> {
  return (await getRunningOwner(dataDir))?.pid ?? null;
}

export type RuntimeClaimResult =
  | { role: 'owner'; pid: number; kind: RuntimeKind }
  | { role: 'observer'; ownerPid: number; ownerKind: RuntimeKind };

/**
 * Soft then hard kill. Returns true if the process is gone.
 * Never signals the current process.
 */
export async function stopPid(pid: number, timeoutMs = 5000, confirm?: () => Promise<boolean>): Promise<boolean> {
  if (pid === process.pid) return false;
  if (!isPidAlive(pid)) return true;

  if (confirm && !await confirm()) return !isPidAlive(pid);
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return !isPidAlive(pid);
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }

  if (!isPidAlive(pid)) return true;

  if (confirm && !await confirm()) return !isPidAlive(pid);
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // ignore
  }

  await new Promise((r) => setTimeout(r, 200));
  return !isPidAlive(pid);
}

// A legacy record is enough to avoid double collection, never to authorize
// a signal. Re-check the launch and directory even before escalating to kill.
export async function stopRuntimeOwner(dir: string, expected: RuntimeOwner): Promise<boolean> {
  if (!expected.instance || !expected.startedAt) return false;
  return stopPid(expected.pid, 5000, async () => {
    const identity = await readProcessIdentity(expected.pid, true);
    if (identity.startedAt !== expected.startedAt) return false;
    const current = await readRuntimeOwner(dir);
    return current?.instance === expected.instance && current?.pid === expected.pid && current.kind === expected.kind;
  });
}

/**
 * Claim exclusive sync/upload ownership via `tud.pid`.
 * If another live process already owns the file, return observer (+ owner kind)
 * unless `force` is set — then stop that process and take the lock.
 */
export async function claimRuntimeOwner(
  dataDir: string,
  opts: { pid?: number; kind: RuntimeKind; force?: boolean; onlyReplace?: RuntimeKind } = { kind: 'cli' },
): Promise<RuntimeClaimResult> {
  const pid = opts.pid ?? process.pid;
  const kind = opts.kind;
  // Serialize startup with a standalone sync. Never wait for another process
  // to stop while holding either lock, since shutdown releases its own record.
  const attempt = () => withDataTransaction(dataDir, () => withOwnerLock(dataDir, async (): Promise<RuntimeClaimResult> => {
    const existing = await readRuntimeOwner(dataDir);
    if (existing && existing.pid !== pid && await isStillSameRuntimeProcessAsync(existing)) {
      return { role: 'observer', ownerPid: existing.pid, ownerKind: existing.kind };
    }
    await writeOwnerUnlocked({ pid, kind }, dataDir);
    return { role: 'owner', pid, kind };
  }));
  const result = await attempt();
  if (result.role === 'owner' || !opts.force || (opts.onlyReplace && opts.onlyReplace !== result.ownerKind)) return result;
  const current = await getRunningOwner(dataDir);
  if (current?.pid === result.ownerPid && current.kind === result.ownerKind) {
    if (!current.instance) throw new Error('无法确认旧版采集进程的数据目录，请先退出该进程再重试');
    if (!await stopRuntimeOwner(dataDir, current) && isPidAlive(current.pid)) {
      throw new Error('无法结束占用进程 ' + runtimeKindLabel(current.kind) + ' pid ' + current.pid);
    }
  }
  return attempt();
}

/** Clear `tud.pid` only when it still points at this process. */
export async function releaseRuntimeOwner(
  dataDir: string,
  pid = process.pid,
): Promise<void> {
  const current = await readRuntimeOwner(dataDir);
  if (current?.pid === pid) {
    await clearPid(dataDir, current);
  }
}

export async function isRuntimeOwner(
  dataDir: string,
  pid = process.pid,
): Promise<boolean> {
  const running = await getRunningOwner(dataDir);
  return running?.pid === pid;
}
