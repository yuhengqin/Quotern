import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const scriptsDir = fileURLToPath(new URL('./', import.meta.url));
const desktopDir = join(scriptsDir, '..');

test('finite Tauri builds and bundles finish when CI closes stdin before preparation', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'tauri-ci-eof-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const scripts = join(fixture, 'scripts');
  await mkdir(scripts);
  await copyFile(join(scriptsDir, 'run-tauri.mjs'), join(scripts, 'run-tauri.mjs'));
  await writeFile(join(scripts, 'prepare-tauri-node.mjs'), `export const hostNodeTriple = () => 'test';
    export const getNodeTarget = () => ({os:'win',arch:'x64',triple:'test'});
    export const prepareTauriNode = () => new Promise(resolve => setTimeout(resolve, 60));`);
  for (const name of ['prepare-tauri-pet.mjs', 'build-sidecar.mjs']) await writeFile(join(scripts, name), '');
  for (const [name, bin] of [['vite', 'vite'], ['@tauri-apps/cli', 'tauri']]) {
    const dir = join(fixture, 'node_modules', name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name, bin: { [bin]: 'command.mjs' } }));
    await writeFile(join(dir, 'command.mjs'), 'console.log(process.argv.slice(2).join(" "));');
  }
  for (const mode of ['build', 'bundle']) {
    const child = spawn(process.execPath, [join(scripts, 'run-tauri.mjs'), mode], {
      stdio: 'pipe', windowsHide: true, env: { ...process.env, QUOTERN_UPDATER_PUBLIC_KEY: '' },
    });
    const done = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.stdin.end();
    assert.equal(await done, 0, output);
    assert.match(output, mode === 'build' ? /^build --no-bundle$/m : /^build$/m);
  }
});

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

test('run-tauri.mjs launched with stdin: ignore lets child finish instead of aborting on immediate stdin EOF', async (t) => {
  const targetDir = await mkdtemp(join(tmpdir(), 'run-tauri-ignore-'));
  t.after(() => rm(targetDir, { recursive: true, force: true }));

  const releaseDir = join(targetDir, 'release');
  await mkdir(releaseDir, { recursive: true });
  const marker = join(targetDir, 'completed.txt');
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    await copyFile(join(systemRoot, 'System32', 'driverquery.exe'), join(releaseDir, 'Quotern.exe'));
  } else {
    const exe = join(releaseDir, 'Quotern');
    await writeFile(exe, `#!/bin/sh\nsleep 0.35\necho done > "${marker}"\nexit 0\n`, 'utf8');
    await chmod(exe, 0o755);
  }

  const child = spawn(process.execPath, [join(scriptsDir, 'run-tauri.mjs'), 'start'], {
    cwd: desktopDir,
    env: { ...process.env, CARGO_TARGET_DIR: targetDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

  const startedAt = Date.now();
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`run-tauri.mjs timed out with stdin: ignore; stderr=${stderr}`));
    }, 10_000);
    child.once('exit', (exitCode, signal) => {
      clearTimeout(timer);
      resolve({ exitCode, signal });
    });
  });

  assert.deepEqual(code, { exitCode: 0, signal: null }, `stderr=${stderr}`);
  if (process.platform === 'win32') {
    assert.ok(stdout.length > 100 && Date.now() - startedAt >= 150, `expected driverquery to run to completion, ms=${Date.now() - startedAt}, length=${stdout.length}`);
  } else {
    assert.equal(existsSync(marker), true, 'expected POSIX child to reach completion after delay');
    assert.ok(Date.now() - startedAt >= 200);
  }
});

test('run-tauri.mjs terminates running child when live parent pipe emits EOF', async (t) => {
  const targetDir = await mkdtemp(join(tmpdir(), 'run-tauri-eof-'));
  t.after(() => rm(targetDir, { recursive: true, force: true }));

  const releaseDir = join(targetDir, 'release');
  await mkdir(releaseDir, { recursive: true });
  if (process.platform === 'win32') {
    // node.exe reads piped stdin until run-tauri.mjs calls current.stdin.end() inside stop() on parent EOF.
    await copyFile(process.execPath, join(releaseDir, 'Quotern.exe'));
  } else {
    const exe = join(releaseDir, 'Quotern');
    await writeFile(exe, '#!/bin/sh\nsleep 10\n', 'utf8');
    await chmod(exe, 0o755);
  }

  const child = spawn(process.execPath, [join(scriptsDir, 'run-tauri.mjs'), 'start'], {
    cwd: desktopDir,
    env: { ...process.env, CARGO_TARGET_DIR: targetDir },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  setTimeout(() => child.stdin.end(), 100);

  const startedAt = Date.now();
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('run-tauri.mjs did not exit after parent pipe EOF'));
    }, 3_000);
    child.once('exit', (exitCode, signal) => {
      clearTimeout(timer);
      resolve({ exitCode, signal });
    });
  });

  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 2_000, `expected prompt shutdown on parent pipe EOF, elapsed=${elapsed}ms`);
  if (process.platform !== 'win32') {
    assert.notEqual(code.exitCode, 0);
  }
});
