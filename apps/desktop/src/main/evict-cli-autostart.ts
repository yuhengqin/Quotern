/**
 * Stop CLI launchd / scheduled-task autostart so KeepAlive cannot revive
 * quotern after the desktop client takes over.
 *
 * Labels must stay aligned with packages/cli service-macos.ts / service-windows.ts.
 */
import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
import { isIsolatedDevRuntime } from 'quotern-core';

const MACOS_LABELS = ['dev.quotern.cli'] as const;
const WINDOWS_TASK_NAMES = ['quotern'] as const;

function macosPlistPath(label: string): string {
  return join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
}

async function runLaunchctl(args: string[]): Promise<void> {
  try { await run('launchctl', args, { timeout: 4_000, killSignal: 'SIGKILL' }); }
  catch (error) {
    // A missing job is normal. Preserve timeout and spawn errors.
    if (typeof (error as NodeJS.ErrnoException).code !== 'number') throw error;
  }
}

async function evictMacosCliAutostart(): Promise<void> {
  const uid = String(process.getuid?.() ?? 501);
  const domain = `gui/${uid}`;
  for (const label of MACOS_LABELS) {
    const plistPath = macosPlistPath(label);
    await runLaunchctl(['bootout', `${domain}/${label}`]);
    await runLaunchctl(['unload', plistPath]);
    if (existsSync(plistPath)) {
      try {
        await unlink(plistPath);
      } catch {
        // ignore
      }
    }
  }
}

async function evictWindowsCliAutostart(): Promise<void> {
  const quoted = WINDOWS_TASK_NAMES.map((name) => `'${name.replace(/'/g, "''")}'`).join(
    ', ',
  );
  await run(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `$ErrorActionPreference = 'SilentlyContinue'; foreach ($taskName in @(${quoted})) { Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue }`,
    ],
    { windowsHide: true, timeout: 8_000, killSignal: 'SIGKILL' },
  );
}

/** Best-effort: never throw. Missing CLI autostart is a no-op. */
export async function evictCliAutostart(): Promise<void> {
  if (isIsolatedDevRuntime()) return;
  try {
    if (process.platform === 'darwin') {
      await evictMacosCliAutostart();
      return;
    }
    if (process.platform === 'win32') {
      await evictWindowsCliAutostart();
    }
  } catch (err) {
    console.warn(
      '[tud-desktop] failed to evict CLI autostart:',
      err instanceof Error ? err.message : err,
    );
  }
}
