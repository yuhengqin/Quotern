#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createDevSession, readDevStatus } from './dev-instance.mjs';
import { startWindowsJob } from './dev-windows-job.mjs';
import { createPosixGroupTracker, posixGroupEndEvidence } from './dev-processes.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv[2] ?? 'cli';
if (mode === 'status') {
  console.log(JSON.stringify(await readDevStatus(root), null, 2));
} else {
  await run().catch((error) => { console.error(error.message); process.exitCode = 1; });
}

function parseOwnerPid(raw) {
  const text = raw.trim();
  if (!text) return null;
  if (text.startsWith('{')) {
    try {
      const pid = JSON.parse(text)?.pid;
      return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
    } catch {
      return null;
    }
  }
  const pid = Number(text);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function isPidDead(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === 'ESRCH';
  }
}

/** Remove stale dev pid/heartbeat files left by a killed child once its process tree is confirmed gone. */
async function cleanupStaleDevOwner(dataDir) {
  if (!dataDir) return;
  for (const name of ['tud.pid', 'tud.heartbeat']) {
    const file = join(dataDir, name);
    try {
      const pid = parseOwnerPid(await readFile(file, 'utf8'));
      if (pid != null && isPidDead(pid)) await rm(file, { force: true });
    } catch (error) {
      if (error?.code !== 'ENOENT') console.warn(`清理开发归属文件失败 (${name}): ${error.message}`);
    }
  }
}

async function run() {
  const session = await createDevSession(root, mode);
  const listenHost = session.env.QUOTERN_DEV_HOST;
  const log = createWriteStream(session.record.logPath, { flags: 'a' });
  const children = [];
  let closing = false;
  let windowsJob;
  let posixTracker;
  let trackingSetup;
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  let stateQueue = Promise.resolve();
  const update = (patch) => (stateQueue = stateQueue.then(() => session.update(patch)));
  function launch(name, command, args, cwd, ipc = false) {
    if (closing) throw new Error('开发会话正在关闭，禁止启动新进程');
    posixTracker?.beforeSpawn();
    const child = spawn(command, args, { cwd, env: session.env, windowsHide: true,
      detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe', ...(ipc ? ['ipc'] : [])] });
    children.push({ name, child });
    for (const [stream, destination] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      stream.on('data', (data) => { destination.write(data); log.write(data); });
    }
    child.on('error', (error) => { console.error(`${name}: ${error.message}`); void shutdown(1); });
    posixTracker?.afterSpawn(child.pid);
    void update({ children: children.filter(({ child: c }) => c.exitCode == null && c.signalCode == null).map(({ name: n, child: c }) => ({ name: n, pid: c.pid })) });
    return child;
  }
  async function shutdown(code) {
    if (closing) return;
    closing = true;
    try {
      // Do not release ownership while an in-flight setup can still update the
      // session record or attach this supervisor to its Job.
      if (trackingSetup) windowsJob = await trackingSetup;
      const cleaned = await Promise.all(children.map(async ({ name, child }) => {
        if (!child.pid) return true;
        if (process.platform === 'win32') {
          if (name === 'build' && child.exitCode != null) return true;
          if (child.exitCode != null || child.signalCode != null) return false;
          if (child.connected) {
            let acknowledged = false;
            const onStopped = (message) => { if (message?.type === 'quotern-dev-stopped') acknowledged = true; };
            child.on('message', onStopped);
            child.send({ type: 'quotern-dev-stop' });
            await waitUntil(() => acknowledged || child.exitCode != null || child.signalCode != null, 2500);
            child.off('message', onStopped);
          }
          // A dead parent cannot prove its descendants are gone. Keep the lease.
          if (child.exitCode != null || child.signalCode != null) return false;
          return killWindowsTree(child);
        }
        // Detached POSIX children have their own group, which remains addressable
        // after the group leader exits. Wait for the group, not just the parent.
        const groupAlive = () => {
          try { process.kill(-child.pid, 0); return true; }
          catch (error) { if (error.code === 'ESRCH') return false; throw error; }
        };
        // Once the leader exits, its historical PGID can be reused. Probe only;
        // neither a completed build nor an exited service authorizes signals.
        if (child.exitCode != null || child.signalCode != null) return waitUntil(() => !groupAlive(), 2500);
        if (!groupAlive()) return true;
        try { process.kill(-child.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
        if (await waitUntil(() => !groupAlive(), 2500)) return true;
        if (child.exitCode != null || child.signalCode != null) return false;
        try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
        return waitUntil(() => !groupAlive(), 2500);
      }));
      await stateQueue;
      const groupReason = posixTracker ? await posixGroupEndEvidence(session.record) : null;
      let confirmed = windowsJob ? await windowsJob.childrenEnded() : cleaned.every(Boolean) && !groupReason;
      // A normal Tauri exit can leave build helpers behind after their parents
      // have exited. Only the observer can still prove which processes belong to us.
      if (windowsJob && !confirmed && code === 0 && mode === 'desktop'
        && children.some(({ name, child }) => name === 'tauri' && child.exitCode === 0)) {
        confirmed = await windowsJob.finishDesktop();
      }
      if (confirmed) {
        if (['desktop', 'cli', 'api'].includes(mode)) await cleanupStaleDevOwner(session.record.dataDir);
        await session.close(code);
      } else {
        console.error(groupReason || '部分服务父进程已退出或进程树清理未确认；保留归属锁，请检查 dev:status 及所属后代进程');
        code = 1;
        await session.update({ status: 'cleanup-required', exitCode: code, stoppedAt: new Date().toISOString() });
      }
    } catch (error) {
      code = 1;
      console.error(`清理未确认，保留归属锁：${error.message}`);
      await session.update({ status: 'cleanup-required', exitCode: code }).catch(() => {});
    } finally {
      windowsJob?.detach();
      for (const { child } of children) {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal);
      process.off('message', onMessage);
      if (process.connected) process.disconnect();
      await new Promise((resolve) => log.end(resolve));
      process.exitCode = code;
      finish();
    }
  }
  async function killWindowsTree(child) {
    // Only the live child created by this supervisor; never port/name/global scans.
    if (child.exitCode != null || child.signalCode != null) return false;
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    const [code] = await once(killer, 'exit');
    return code === 0 && await waitUntil(() => child.exitCode != null || child.signalCode != null, 2500);
  }
  async function waitUntil(check, timeout) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (check()) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return check();
  }
  const onSignal = () => { void shutdown(0); };
  const onMessage = (message) => { if (message?.type === 'quotern-dev-stop') void shutdown(0); };
  process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);
  // A test/controller can request cleanup through the supervisor's own IPC channel.
  if (process.send) process.on('message', onMessage);
  function toolBin(packageRoot, tool, relativeBin) {
    const require = createRequire(join(packageRoot, 'package.json'));
    return join(dirname(require.resolve(`${tool}/package.json`)), relativeBin);
  }
  try {
    trackingSetup = process.platform === 'win32' ? startWindowsJob(session) : (async () => {
      posixTracker = createPosixGroupTracker(session.record);
      await update({ processTracker: posixTracker.descriptor });
      return null;
    })();
    windowsJob = await trackingSetup;
    if (closing) return await done;
    console.log(`[Quotern dev] ${session.record.branch || '(detached)'} · ${root}`);
    console.log(`会话 ${session.record.sessionId} / PID ${process.pid}`);
    const apiAddress = mode === 'desktop' ? 'IPC' : mode === 'ui' ? session.env.VITE_CLI_API_ORIGIN : `http://${listenHost}:${session.config.apiPort}`;
    console.log(`API ${apiAddress} · Vite http://${listenHost}:${mode === 'desktop' ? session.config.desktopPort : session.config.uiPort}`);
    console.log(`数据 ${session.config.dataDir}\n归属 ${session.recordPath}\n日志 ${session.record.logPath}`);
    if (mode !== 'ui') {
      const entry = process.env.npm_execpath;
      if (!entry) throw new Error('请通过 pnpm dev:cli / dev:desktop 启动，以使用仓库指定的包管理器');
      const args = mode === 'desktop' ? ['--filter', 'quotern-desktop^...', 'build'] : ['build:cli'];
      const build = launch('build', process.execPath, [entry, ...args], root);
      await update({ status: 'building' });
      const [code] = await once(build, 'exit');
      if (closing) return await done;
      if (code !== 0) { await shutdown(code ?? 1); return; }
    }
    if (closing) return await done;
    const services = [];
    if (mode === 'cli' || mode === 'api') {
      services.push(launch('cli', process.execPath, [join(root, 'packages/cli/bin/quotern.js'), 'start', '--port', String(session.config.apiPort), '--host', listenHost, '--quotern-dev-instance', session.record.sessionId], root, true));
    }
    if (mode === 'cli' || mode === 'ui') {
      const cwd = join(root, 'packages/dashboard');
      services.push(launch('vite', process.execPath, [toolBin(cwd, 'vite', 'bin/vite.js'), '--host', listenHost, '--port', String(session.config.uiPort), '--strictPort'], cwd));
    }
    if (mode === 'desktop') {
      const cwd = join(root, 'apps/desktop');
      services.push(launch('tauri', process.execPath, [join(cwd, 'scripts/run-tauri.mjs'), 'dev'], cwd));
    }
    for (const child of services) child.on('exit', (code) => { if (!closing) void shutdown(code ?? 1); });
    await update({ status: 'running' });
    await done;
  } catch (error) { console.error(error.message); await shutdown(1); }
}
