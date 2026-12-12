import { realpathSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  resolveDataDir,
  logsDir,
  clearPid,
  getRunningOwner,
  getRunningPid,
  isPidAlive,
  pidFilePath,
  readPid,
  readRuntimeOwner,
  stopPid,
  writePid,
  writeRuntimeOwner,
} from 'quotern-core';

import { DEFAULT_HOST, formatListenUrl } from './args.js';

export {
  clearPid,
  getRunningOwner,
  getRunningPid,
  isPidAlive,
  pidFilePath,
  readPid,
  readRuntimeOwner,
  stopPid,
  writePid,
  writeRuntimeOwner,
};

export function daemonLogPath(dataDir = resolveDataDir()): string {
  return join(logsDir(dataDir), 'daemon.log');
}

export async function ensureDaemonLogDir(dataDir = resolveDataDir()): Promise<string> {
  const dir = logsDir(dataDir);
  await mkdir(dir, { recursive: true });
  return dir;
}

async function readLivePid(dataDir: string): Promise<number | null> {
  return (await getRunningOwner(dataDir))?.pid ?? null;
}

/** True when local-api `/health` returns `{ ok: true }`. */
export async function probeLocalHealth(
  port: number,
  host = DEFAULT_HOST,
  instance?: string,
): Promise<boolean> {
  try {
    const res = await fetch(`${formatListenUrl(host, port)}/health`, {
      signal: AbortSignal.timeout(400), redirect: 'error',
    });
    if (!res.ok || (instance && res.headers.get('X-Quotern-Instance') !== instance)) return false;
    const body = (await res.json()) as { ok?: unknown };
    return body.ok === true;
  } catch {
    return false;
  }
}

export async function waitForPid(
  dataDir = resolveDataDir(),
  timeoutMs = 15_000,
): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pid = await readLivePid(dataDir);
    if (pid != null) return pid;
    await new Promise((r) => setTimeout(r, 200));
  }
  return getRunningPid(dataDir);
}

export interface ServiceReady {
  pid: number | null;
  health: boolean;
}

/** Only the runtime itself can claim this directory. An unrelated port is not proof. */
export async function waitForServiceReady(
  dataDir: string,
  port: number,
  host = DEFAULT_HOST,
  timeoutMs = 15_000,
): Promise<ServiceReady> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const owner = await getRunningOwner(dataDir);
    if (owner?.kind === 'cli' && owner.instance && await probeLocalHealth(port, host, owner.instance)) {
      const current = await getRunningOwner(dataDir);
      if (current?.pid === owner.pid && current.instance === owner.instance) return { pid: owner.pid, health: true };
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return { pid: null, health: false };
}

export async function readDaemonLogTail(
  dataDir = resolveDataDir(),
  maxChars = 2000,
): Promise<string> {
  try {
    const raw = await readFile(daemonLogPath(dataDir), 'utf8');
    const trimmed = raw.trimEnd();
    if (!trimmed) return '';
    return trimmed.length <= maxChars ? trimmed : trimmed.slice(-maxChars);
  } catch {
    return '';
  }
}

function resolveExistingPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function resolveServiceCommand(cliBinPath: string): {
  nodePath: string;
  args: string[];
  commandLine: string;
} {
  // fnm/nvm shims live in session-specific dirs; persist the real binary.
  const nodePath = resolveExistingPath(process.execPath);
  const binPath = resolveExistingPath(cliBinPath);
  const args = [binPath, 'start'];
  const commandLine =
    process.platform === 'win32'
      ? `"${nodePath}" "${binPath}" start`
      : `${shellQuote(nodePath)} ${shellQuote(binPath)} start`;
  return { nodePath, args, commandLine };
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
