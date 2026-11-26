import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const scriptsDir = fileURLToPath(new URL('./', import.meta.url));
const desktopDir = join(scriptsDir, '..');

test('run-tauri.mjs exits promptly after child terminates even when parent keeps stdin open', async (t) => {
  const targetDir = await mkdtemp(join(tmpdir(), 'run-tauri-stdin-'));
  t.after(() => rm(targetDir, { recursive: true, force: true }));

  const releaseDir = join(targetDir, 'release');
  await mkdir(releaseDir, { recursive: true });
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    await copyFile(join(systemRoot, 'System32', 'whoami.exe'), join(releaseDir, 'Quotern.exe'));
  } else {
    const exe = join(releaseDir, 'Quotern');
    await writeFile(exe, '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(exe, 0o755);
  }

  const child = spawn(process.execPath, [join(scriptsDir, 'run-tauri.mjs'), 'start'], {
    cwd: desktopDir,
    env: { ...process.env, CARGO_TARGET_DIR: targetDir },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  // Explicitly keep child.stdin open (do not call child.stdin.end()).
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`run-tauri.mjs hung with open stdin pipe; stderr=${stderr}`));
    }, 5_000);
    child.once('exit', (exitCode, signal) => {
      clearTimeout(timer);
      resolve({ exitCode, signal });
    });
  });

  assert.deepEqual(code, { exitCode: 0, signal: null }, `stderr=${stderr}`);
});
