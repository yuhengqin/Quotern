import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SEEDED_CODEX, seedCodexSession } from '../packages/core/test/platform-fixtures.ts';
import { QUOTA_PROVIDER_DESCRIPTORS } from '../packages/core/src/quota/shared/provider-descriptors.ts';

const exec = promisify(execFile);
const driver = fileURLToPath(new URL('./macos-packaged-ui.js', import.meta.url));

function groupSignal(pid, signal) {
  try { process.kill(-pid, signal); return true; }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    if (signal === 0 && error.code === 'EPERM') return true;
    throw error;
  }
}

async function waitForExit(child, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (groupSignal(child.pid, 0) && Date.now() < end) await delay(100);
  return !groupSignal(child.pid, 0);
}

async function main() {
  if (process.platform !== 'darwin' || !process.argv[2]) throw Error('Usage on macOS: macos-packaged-session.mjs /path/to/Quotern.app');
  const app = await realpath(resolve(process.argv[2]));
  const executable = join(app, 'Contents/MacOS/Quotern');
  const architecture = process.arch;
  if (architecture === 'x64') {
    const { stdout } = await exec('/usr/bin/arch', ['-x86_64', '/usr/sbin/sysctl', '-in', 'sysctl.proc_translated']);
    if (stdout.trim() === '1') throw Error('Native macOS acceptance cannot run through Rosetta');
  }
  const { stdout: binary } = await exec('/usr/bin/file', ['-b', executable]);
  assert.equal(binary.trim(), 'Mach-O 64-bit executable ' + (architecture === 'x64' ? 'x86_64' : architecture), 'Select the package for this Mac');
  // WKWebView uses this login session's persistent store on macOS. Keep the
  // real user's apps, sessions and credentials outside the acceptance account.
  const personal = ['.quotern', '.codex', '.claude', 'Library/Application Support/Quotern', 'Library/Application Support/quotern-desktop'];
  const account = userInfo();
  if ((await stat('/dev/console')).uid !== account.uid || personal.some(relative => existsSync(join(account.homedir, relative)))) {
    throw Error('Use a clean macOS test login or VM for packaged acceptance');
  }
  const interrupted = new AbortController();
  const abort = () => interrupted.abort(Error('Packaged acceptance was interrupted'));
  const ui = (...args) => exec('/usr/bin/osascript', ['-l', 'JavaScript', driver, ...args], { timeout: 210_000, signal: interrupted.signal });
  await ui('preflight');
  const root = await mkdtemp(join(tmpdir(), 'quotern-packaged-session-'));
  const sources = join(root, 'sources');
  const data = join(root, 'data');
  const profile = join(root, 'profile');
  const sessionTitle = 'Quotern release acceptance';
  const total = SEEDED_CODEX.inputTokens + SEEDED_CODEX.outputTokens;
  const log = await open(join(root, 'desktop.log'), 'w');
  let child;
  let passed = false;
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  try {
    await seedCodexSession(sources, new Date(Date.now() - 60_000));
    await writeFile(join(sources, '.codex/session_index.jsonl'), JSON.stringify({ id: SEEDED_CODEX.sessionId, thread_name: sessionTitle }) + '\n');
    await mkdir(join(profile, 'quota'), { recursive: true });
    const channels = Object.fromEntries(QUOTA_PROVIDER_DESCRIPTORS.map(({ id }) => [id, false]));
    await writeFile(join(profile, 'quota/preferences.json'), JSON.stringify({ channels }));
    await writeFile(join(profile, 'desktop-prefs.json'), JSON.stringify({ localePreference: 'en', openAtLogin: false }));
    const env = {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: sources, TMPDIR: root,
      AI_USAGE_CODEX_HOME: join(sources, '.codex'), XDG_CONFIG_HOME: join(sources, '.config'),
      QUOTERN_DEV_ISOLATED: '1', QUOTERN_DATA_DIR: data, QUOTERN_CONFIG_HOME: join(root, 'config'),
      QUOTERN_DESKTOP_USER_DATA: profile,
    };
    interrupted.signal.throwIfAborted();
    child = spawn(executable, [], { env, cwd: root, detached: true, stdio: ['ignore', log.fd, log.fd] });
    await new Promise((accept, reject) => { child.once('spawn', accept); child.once('error', reject); });
    const pid = String(child.pid);
    const { stdout } = await ui('session', pid, app, sessionTitle, SEEDED_CODEX.model, String(total));
    const { homeTokens, reopenedTokens, detailTokens } = JSON.parse(stdout);
    assert.equal(homeTokens, total, 'Home usage differs from the source fixture');
    assert.equal(reopenedTokens, total, 'Restored window usage differs from the source fixture');
    assert.equal(detailTokens, total, 'Session usage differs from the source fixture');

    const owner = JSON.parse(await readFile(join(data, 'tud.pid'), 'utf8'));
    assert.equal(owner.kind, 'desktop');
    const ps = await exec('/bin/ps', ['-axo', 'pid=,ppid=,pgid=']);
    const processes = ps.stdout.trim().split('\n').map(line => line.trim().split(/\s+/).map(Number))
      .filter(([, , group]) => group === child.pid);
    assert.ok(processes.some(([id, parent]) => id === owner.pid && parent === child.pid), 'Owner must be the packaged app’s sidecar');
    await ui('quit', pid, app);
    assert.ok(await waitForExit(child, 30_000), 'Quotern processes remained after normal Quit');
    assert.equal(child.exitCode, 0, 'Quotern did not exit normally');
    for (const name of ['tud.pid', 'tud.heartbeat']) assert.equal(existsSync(join(data, name)), false, `Stale ${name} after Quit`);
    const { stdout: system } = await exec('/usr/bin/sw_vers', ['-productVersion']);
    interrupted.signal.throwIfAborted();
    const result = { architecture, systemVersion: system.trim(), sessionId: SEEDED_CODEX.sessionId, homeTokens, reopenedTokens, detailTokens, cleanExit: true,
      hostPid: child.pid, sidecarPid: owner.pid, processGroup: processes.map(([id]) => id) };
    console.log(JSON.stringify(result));
    passed = true;
  } finally {
    try {
      if (child?.pid && groupSignal(child.pid, 0)) {
        groupSignal(child.pid, 'SIGTERM');
        if (!await waitForExit(child, 5000)) {
          groupSignal(child.pid, 'SIGKILL');
          assert.ok(await waitForExit(child, 5000), 'Could not reap this test process group');
        }
      }
    } finally {
      process.off('SIGINT', abort);
      process.off('SIGTERM', abort);
      await log.close();
      if (passed) await rm(root, { recursive: true, force: true });
      else console.error('Packaged session diagnostics:', root);
    }
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
