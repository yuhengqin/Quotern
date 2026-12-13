import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import {
  argsMatchRuntimeKind,
  claimRuntimeOwner,
  clearPid,
  getRunningOwner,
  getRunningPid,
  isStillSameRuntimeProcess,
  parseRuntimeOwner,
  pidFilePath,
  readProcessArgs,
  readProcessStart,
  readRuntimeOwner,
  resetProcessFieldCache,
  releaseRuntimeOwner,
  stopPid,
  stopRuntimeOwner,
  writePid,
  writeRuntimeOwner,
} from '../src/runtime-pid.js';
import { sameProcessStart } from '../src/runtime-process-async.js';
import {
  HEARTBEAT_STALE_MS,
  isHeartbeatFresh,
  readRuntimeHeartbeat,
  touchRuntimeHeartbeat,
} from '../src/runtime-supervisor.js';

test('Windows owner validation keeps timers responsive while inspecting a live process', { skip: process.platform !== 'win32' }, async t => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { child.kill(); });
  assert.ok(child.pid);
  const startedAt = readProcessStart(child.pid);
  assert.ok(startedAt);
  const dir = await mkdtemp(join(tmpdir(), 'quotern-async-pid-'));
  await writeFile(pidFilePath(dir), JSON.stringify({ pid: child.pid, kind: 'cli', startedAt }));
  resetProcessFieldCache();
  let previous = performance.now(), longest = 0;
  const timer = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - previous); previous = now; }, 5);
  t.after(() => clearInterval(timer));
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal((await getRunningOwner(dir))?.pid, child.pid);
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.ok(longest < 200, `owner validation blocked timers for ${Math.round(longest)}ms`);
});

test('Windows process start comparison uses exact instants across signed minute offsets', { skip: process.platform !== 'win32' }, () => {
  const iso = '2026-12-31T20:00:00.1234560Z';
  const east = '20270101013000.123456+330';
  const west = '20261231163000.123456-210';
  assert.equal(sameProcessStart(iso, east), true);
  assert.equal(sameProcessStart(west, iso), true);
  assert.equal(sameProcessStart(east, west), true);
  assert.equal(sameProcessStart(iso, '20270101013000.123455+330'), false);
  assert.equal(sameProcessStart(iso, '20270101013000.123456+331'), false);
  assert.equal(sameProcessStart(iso, '20270101013000.123456+***'), false);
  assert.equal(sameProcessStart('2027-03-01T20:00:00.1234560Z', '20270229200000.123456+000'), false);
});

test('parseRuntimeOwner accepts JSON and legacy plain pid', () => {
  assert.deepEqual(parseRuntimeOwner('{"pid":42,"kind":"desktop"}'), {
    pid: 42,
    kind: 'desktop',
  });
  assert.deepEqual(
    parseRuntimeOwner('{"pid":42,"kind":"desktop","startedAt":"Thu Aug 13 20:04:12 2026"}'),
    {
      pid: 42,
      kind: 'desktop',
      startedAt: 'Thu Aug 13 20:04:12 2026',
    },
  );
  assert.deepEqual(parseRuntimeOwner('1234'), { pid: 1234, kind: 'cli' });
  assert.equal(parseRuntimeOwner(''), null);
  assert.equal(parseRuntimeOwner('{"pid":1,"kind":"web"}'), null);
});

test('claimRuntimeOwner becomes owner when no pid', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-pid-'));
  const claim = await claimRuntimeOwner(dir, {
    pid: process.pid,
    kind: 'cli',
  });
  assert.equal(claim.role, 'owner');
  if (claim.role === 'owner') {
    assert.equal(claim.pid, process.pid);
    assert.equal(claim.kind, 'cli');
  }
  const running = await getRunningOwner(dir);
  assert.equal(running?.pid, process.pid);
  assert.equal(running?.kind, 'cli');
  assert.ok(running?.startedAt);
  const parsed = JSON.parse(await readFile(pidFilePath(dir), 'utf8')) as {
    pid: number;
    kind: string;
    startedAt?: string;
  };
  assert.equal(parsed.pid, process.pid);
  assert.equal(parsed.kind, 'cli');
  assert.ok(parsed.startedAt);
  if (process.platform === 'win32') assert.equal(sameProcessStart(parsed.startedAt, readProcessStart(process.pid)), true);
  await releaseRuntimeOwner(dir, process.pid);
});

test('claimRuntimeOwner returns observer with owner kind', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-pid-'));
  await writeRuntimeOwner({ pid: process.pid, kind: 'desktop' }, dir);
  const claim = await claimRuntimeOwner(dir, {
    pid: process.pid + 99999,
    kind: 'cli',
  });
  assert.equal(claim.role, 'observer');
  if (claim.role === 'observer') {
    assert.equal(claim.ownerPid, process.pid);
    assert.equal(claim.ownerKind, 'desktop');
  }
});

test('legacy leftover pid of an unrelated live process is cleared', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-pid-'));
  await writeFile(pidFilePath(dir), `${process.pid}\n`, 'utf8');
  assert.equal(await getRunningOwner(dir), null);
  assert.equal(await getRunningPid(dir), null);
});

test('stale desktop pid without matching process is cleared', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-pid-'));
  await writeFile(
    pidFilePath(dir),
    `${JSON.stringify({ pid: process.pid, kind: 'desktop' })}\n`,
    'utf8',
  );
  assert.equal(await getRunningOwner(dir), null);
});

test('readProcessStart uses C locale weekday/month names', () => {
  if (process.platform === 'win32') return;
  const start = readProcessStart(process.pid);
  assert.ok(start);
  assert.match(
    start,
    /^[A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/,
  );
});

test('startedAt mismatch is treated as PID reuse', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-pid-'));
  await writeFile(
    pidFilePath(dir),
    `${JSON.stringify({
      pid: process.pid,
      kind: 'cli',
      startedAt: 'not-the-real-start-stamp',
    })}\n`,
    'utf8',
  );
  assert.equal(await getRunningOwner(dir), null);
});

test('releaseRuntimeOwner only clears own pid', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-pid-'));
  await writePid(process.pid, dir, 'desktop');
  await releaseRuntimeOwner(dir, process.pid + 1);
  assert.equal(await getRunningPid(dir), process.pid);
  await releaseRuntimeOwner(dir, process.pid);
  assert.equal(await getRunningPid(dir), null);
  await clearPid(dir);
});

test('argsMatchRuntimeKind recognizes Quotern binaries while rejecting workspace paths', () => {
  for (const command of [
    'node /home/me/src/quotern/packages/cli/bin/quotern.js start',
    'node /usr/lib/node_modules/quotern/bin/quotern.js start',
    String.raw`node C:\Users\me\AppData\Roaming\npm\node_modules\quotern\bin\quotern.js start`,
    'quotern start',
    '/usr/local/bin/quotern start',
    String.raw`C:\npm\quotern.cmd start`,
    '"/usr/bin/node" "/home/me/My Workspace/quotern/packages/cli/bin/quotern.js" start',
    '/Users/me/Library/Application Support/fnm/node-versions/v24/installation/bin/node /usr/local/lib/node_modules/quotern/bin/quotern.js start',
    String.raw`"C:\Program Files\nodejs\node.exe" "C:\Users\me\My Workspace\quotern\bin\quotern.js" start`,
  ]) {
    assert.equal(argsMatchRuntimeKind(command, 'cli'), true, command);
    assert.equal(argsMatchRuntimeKind(command, 'desktop'), false, command);
  }
  for (const command of [
    '/Applications/Quotern.app/Contents/MacOS/Quotern',
    String.raw`C:\Users\me\AppData\Local\Programs\Quotern\Quotern.exe`,
    String.raw`C:\Downloads\Quotern.Portable.exe`,
    '/home/me/Apps/Quotern.AppImage',
    'node /home/me/src/quotern/node_modules/quotern-desktop/out/main/index.js',
    '/path/to/electron /Users/me/Quotern/apps/desktop/out/main/index.js',
    String.raw`C:\electron\electron.exe C:\src\Quotern\apps\desktop\out\main\index.js`,
  ]) {
    assert.equal(argsMatchRuntimeKind(command, 'desktop'), true, command);
    assert.equal(argsMatchRuntimeKind(command, 'cli'), false, command);
  }
  for (const command of [
    '/home/me/src/quotern',
    '/home/me/src/quotern-desktop',
    'node /home/me/src/not-quotern.js',
    'node /home/me/src/quotern.js.map',
    '/usr/bin/vim /home/me/src/quotern/packages/cli/bin/quotern.js',
    '/Applications/Cursor.app/Contents/MacOS/Cursor /repo/packages/cli/bin/quotern.js',
    '/usr/bin/vim /Applications/Quotern.app/Contents/MacOS/Quotern',
    '/Applications/Cursor.app/Contents/MacOS/Cursor /Applications/Quotern.app/Contents/MacOS/Quotern',
    'node /repo/other.js /repo/packages/cli/bin/quotern.js',
    'node /opt/worker --config quotern.js',
    'node /opt/worker ./quotern.js',
    'node "/opt/my worker quotern.js"',
    String.raw`node C:\tools\worker.js --config quotern.js --exe C:\tools\runner.exe`,
    '/Applications/Cursor.app/Contents/MacOS/Cursor /home/me/src/quotern',
    'Cursor Helper (Plugin): extension-host (user) quotern [3-70]',
    'node /home/me/src/quotern/node_modules/quotern-core/dist/index.js',
    'node /home/me/src/quotern/node_modules/quotern-dashboard/dist/index.js',
  ]) {
    assert.equal(argsMatchRuntimeKind(command, 'cli'), false, command);
    assert.equal(argsMatchRuntimeKind(command, 'desktop'), false, command);
  }
});

test('argsMatchRuntimeKind does not treat IDE hosts in this repo as desktop or cli', () => {
  assert.equal(
    argsMatchRuntimeKind(
      'Cursor Helper (Plugin): extension-host (user) Quotern [3-70]',
      'desktop',
    ),
    false,
  );
  assert.equal(
    argsMatchRuntimeKind(
      'Cursor Helper (Plugin): extension-host (user) Quotern [3-70]',
      'cli',
    ),
    false,
  );
  assert.equal(
    argsMatchRuntimeKind(
      'Cursor Helper (Plugin): extension-host (retrieval) Quotern [3-71]',
      'desktop',
    ),
    false,
  );
  assert.equal(
    argsMatchRuntimeKind(
      '/Applications/Trae.app/.../Trae Helper (Plugin) --vscode-crash-reporter-process-type=extensionHost',
      'desktop',
    ),
    false,
  );
  // Linux Cursor / VS Code utility process (camelCase extensionHost).
  assert.equal(
    argsMatchRuntimeKind(
      '/usr/share/cursor/cursor --type=utility --utility-sub-type=node.mojom.NodeService --vscode-crash-reporter-process-type=extensionHost /home/me/src/Quotern',
      'desktop',
    ),
    false,
  );
  assert.equal(
    argsMatchRuntimeKind(
      '/usr/share/cursor/cursor --type=utility --utility-sub-type=node.mojom.NodeService --vscode-crash-reporter-process-type=extensionHost /home/me/src/Quotern',
      'cli',
    ),
    false,
  );
  // Bare workspace / repo path must not match without a real desktop/CLI binary.
  assert.equal(
    argsMatchRuntimeKind('/Users/me/Documents/github/Quotern', 'desktop'),
    false,
  );
  assert.equal(
    argsMatchRuntimeKind('/home/me/src/Quotern', 'cli'),
    false,
  );
  assert.equal(
    argsMatchRuntimeKind(
      '/Applications/Cursor.app/Contents/MacOS/Cursor /Users/me/Quotern',
      'desktop',
    ),
    false,
  );
});

test('argsMatchRuntimeKind recognizes only the embedded desktop Node entry', () => {
  for (const command of [
    '/opt/quotern-node /repo/apps/desktop/out/sidecar/quotern-desktop-runtime.cjs --port 123',
    '/Applications/Quotern.app/Contents/MacOS/quotern-node /Applications/Quotern.app/Contents/Resources/node/quotern-desktop-runtime.cjs',
    '"/Applications/Quotern App.app/Contents/Resources/node/quotern-node" "/Applications/Quotern App.app/Contents/Resources/node/quotern-desktop-runtime.cjs"',
    '/Applications/Quotern App.app/Contents/Resources/node/quotern-node /Applications/Quotern App.app/Contents/Resources/node/quotern-desktop-runtime.cjs',
    String.raw`"C:\Program Files\Quotern\node\quotern-node.exe" "C:\Program Files\Quotern\node\quotern-desktop-runtime.cjs"`,
    String.raw`C:\Program Files\Quotern\node\quotern-node.exe C:\Program Files\Quotern\node\quotern-desktop-runtime.cjs`,
    '"/opt/quotern-node" "/home/me/My Workspace/apps/desktop/out/sidecar/quotern-desktop-runtime.cjs"',
  ]) {
    assert.equal(argsMatchRuntimeKind(command, 'desktop'), true, command);
    assert.equal(argsMatchRuntimeKind(command, 'cli'), false, command);
  }
  for (const command of [
    '/Applications/Quotern.app/Contents/MacOS/quotern-node /Applications/Quotern.app/Contents/Resources/node/sync-worker.cjs',
    '/Applications/Quotern.app/Contents/MacOS/quotern-node /Applications/Quotern.app/Contents/Resources/node/session-analysis-worker.cjs',
    '/usr/bin/node /repo/apps/desktop/out/sidecar/quotern-desktop-runtime.cjs',
    '/opt/quotern-node -e /repo/apps/desktop/out/sidecar/quotern-desktop-runtime.cjs',
    '/opt/quotern-node --require /repo/node/quotern-desktop-runtime.cjs',
    '/repo/electron/apps/desktop/quotern-node -e /repo/node/quotern-desktop-runtime.cjs',
    '/opt/quotern-node /repo/worker.cjs /repo/node/quotern-desktop-runtime.cjs',
    '/opt/quotern-node /repo/worker /repo/apps/desktop/out/sidecar/quotern-desktop-runtime.cjs',
    '/repo/node/quotern-node /repo/node/worker /repo/node/quotern-desktop-runtime.cjs',
    '/opt/quotern-node apps/desktop/out/sidecar/quotern-desktop-runtime.cjs',
    '/opt/quotern-node /repo/node/worker.cjs',
    '/opt/quotern-node /repo/node/quotern-desktop-runtime.cjs.map',
    '/opt/quotern-node /repo/node/quotern-desktop-runtime.cjs/other',
  ]) {
    assert.equal(argsMatchRuntimeKind(command, 'desktop'), false, command);
    assert.equal(argsMatchRuntimeKind(command, 'cli'), false, command);
  }
});

test('stopPid refuses to signal the current process', async () => {
  assert.equal(await stopPid(process.pid), false);
  assert.equal(await stopPid(0), true);
});

test('desktop takes over the same directory but cannot signal an owner copied from elsewhere', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-pid-a-'));
  const other = await mkdtemp(join(tmpdir(), 'quotern-pid-b-'));
  const entry = new URL('../src/runtime-pid.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    'import {claimRuntimeOwner} from ' + JSON.stringify(entry) + '; await claimRuntimeOwner(process.argv[1]); console.log("ready"); setTimeout(()=>{},60000)', dir]);
  t.after(async () => {
    if (!child.signalCode && child.exitCode === null) child.kill();
    await Promise.all([dir, other].map(path => rm(path, { recursive: true, force: true })));
  });
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(30_000) });
  const options = { kind: 'desktop', force: true, onlyReplace: 'cli' } as const;
  await copyFile(pidFilePath(dir), pidFilePath(other));
  const foreign = await claimRuntimeOwner(other, options);
  assert.equal(child.signalCode, null);
  assert.equal(child.exitCode, null);
  assert.equal((await getRunningOwner(dir))?.pid, child.pid);
  assert.equal(foreign.role, 'owner');
  const exit = once(child, 'exit');
  const local = await claimRuntimeOwner(dir, options);
  assert.equal(local.role, 'owner');
  await exit;
  assert.equal((await getRunningOwner(dir))?.kind, 'desktop');
});

test('Windows verifies a WMIC owner stamp against a CIM probe without losing microseconds', { skip: process.platform !== 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-pid-wmic-'));
  const other = await mkdtemp(join(tmpdir(), 'quotern-pid-wmic-mismatch-'));
  const entry = new URL('../src/runtime-pid.js', import.meta.url).href;
  const identity = new URL('../src/runtime-process-async.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { writeRuntimeOwner } from ${JSON.stringify(entry)};
    import { isCurrentProcessStart, readCurrentProcessStart } from ${JSON.stringify(identity)};
    const start = await readCurrentProcessStart();
    const wholeSecond = Date.parse(start.slice(0, 19) + 'Z');
    const offsetMinutes = 480;
    const wallTime = new Date(wholeSecond + offsetMinutes * 60000).toISOString().slice(0, 19).replace(/[^0-9]/g, '');
    const micros = Number(start.slice(20, 26));
    const stampWithMicros = value => wallTime + '.' + String(value).padStart(6, '0') + '+480';
    const same = stampWithMicros(micros);
    const different = stampWithMicros(micros % 2 === 0 ? micros + 1 : micros - 1);
    await writeRuntimeOwner({ pid: process.pid, kind: 'cli', startedAt: same }, process.argv[1]);
    await writeRuntimeOwner({ pid: process.pid, kind: 'cli', startedAt: different }, process.argv[2]);
    process.send({ start, cachedMatch: isCurrentProcessStart(same), cachedMismatch: isCurrentProcessStart(different) });
    setTimeout(() => {}, 60000);
  `, dir, other], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.signalCode === null && child.exitCode === null) child.kill();
    await exited;
    await Promise.all([dir, other].map(path => rm(path, { recursive: true, force: true })));
  });
  const [{ start, cachedMatch, cachedMismatch }] = await once(child, 'message', { signal: AbortSignal.timeout(30_000) });
  assert.match(start, /\.\d{6}0Z$/);
  assert.equal(sameProcessStart(start, readProcessStart(child.pid!)), true);
  const mismatched = await readRuntimeOwner(other);
  assert.ok(mismatched?.instance);
  assert.equal(isStillSameRuntimeProcess(mismatched), false);
  assert.equal(await stopRuntimeOwner(other, mismatched), false);
  assert.equal(await getRunningOwner(other), null);
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, null);

  const owner = await readRuntimeOwner(dir);
  assert.ok(owner?.instance);
  assert.match(owner.startedAt!, /^\d{14}\.\d{6}\+480$/);
  assert.equal(isStillSameRuntimeProcess(owner), true);
  assert.deepEqual(await getRunningOwner(dir), owner);
  assert.equal(cachedMatch, true);
  assert.equal(cachedMismatch, false);
  await copyFile(pidFilePath(dir), pidFilePath(other));
  assert.equal(await stopRuntimeOwner(other, owner), false);
  assert.equal(await stopRuntimeOwner(dir, owner), true);
  await exited;
});

test('heartbeat freshness expires after stale window or dead pid', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-hb-'));
  await touchRuntimeHeartbeat({ pid: process.pid, kind: 'desktop' }, dir);
  const fresh = await readRuntimeHeartbeat(dir);
  assert.ok(fresh);
  assert.equal(isHeartbeatFresh(fresh), true);
  assert.equal(
    isHeartbeatFresh(fresh, (fresh?.at ?? 0) + HEARTBEAT_STALE_MS + 1),
    false,
  );
  assert.equal(
    isHeartbeatFresh({ pid: 999_999_999, kind: 'desktop', at: Date.now() }),
    false,
  );
});

test('readProcessStart and readProcessArgs can inspect the running process', () => {
  // Guards the platform probes themselves. On Windows these shell out, and the
  // tool they used (`wmic`) no longer ships with Windows 11 / Server 2025 — the
  // probes then returned null for every pid and isStillSameRuntimeProcess
  // rejected every recorded owner, so nothing could hold the runtime lock.
  const start = readProcessStart(process.pid);
  const args = readProcessArgs(process.pid);
  assert.ok(start, `readProcessStart(${process.pid}) returned ${String(start)}`);
  assert.ok(args, `readProcessArgs(${process.pid}) returned ${String(args)}`);
});
