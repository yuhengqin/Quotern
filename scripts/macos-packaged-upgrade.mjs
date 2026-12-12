import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SEEDED_CODEX, seedCodexSession } from '../packages/core/test/platform-fixtures.ts';
import { QUOTA_PROVIDER_DESCRIPTORS } from '../packages/core/src/quota/shared/provider-descriptors.ts';

const exec = promisify(execFile);
const driver = fileURLToPath(new URL('./macos-packaged-ui.js', import.meta.url));
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const runtime = 'Contents/Resources/node/quotern-desktop-runtime.cjs';
const digest = async app => createHash('sha256').update(await readFile(join(app, runtime))).digest('hex');

async function inspect(app) {
  await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  const policy = await json(join(app, 'Contents/Resources/node/release-mode.json'));
  assert.equal(policy.mode, 'adhoc');
  const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  for (const name of ['Quotern', 'quotern-node']) {
    const { stdout } = await exec('/usr/bin/file', ['-b', join(app, 'Contents/MacOS', name)]);
    assert.equal(stdout.trim(), 'Mach-O 64-bit executable ' + arch);
  }
  return { version: policy.version, sha256: await digest(app) };
}

async function main() {
  if (process.platform !== 'darwin' || process.argv.length !== 4) throw Error('Usage: macos-packaged-upgrade.mjs previous.app candidate.app');
  const [previous, candidate] = await Promise.all(process.argv.slice(2).map(file => realpath(file)));
  if (process.arch === 'x64') {
    const { stdout } = await exec('/usr/sbin/sysctl', ['-in', 'sysctl.proc_translated']);
    assert.notEqual(stdout.trim(), '1', 'Rosetta cannot provide native Intel acceptance');
  }
  const before = await inspect(previous), after = await inspect(candidate);
  assert.notEqual(before.sha256, after.sha256, 'The two packages contain the same runtime');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'quotern-upgrade-')));
  const home = join(root, 'home'), data = join(root, 'data'), profile = join(root, 'profile');
  const app = join(root, 'Applications/Quotern.app');
  const start = new Date(Date.now() - 120_000);
  const session = join(home, '.codex/sessions', ...start.toISOString().slice(0, 10).split('-'), 'rollout-seed.jsonl');
  const initial = SEEDED_CODEX.inputTokens + SEEDED_CODEX.outputTokens;
  await seedCodexSession(home, start);
  await mkdir(join(root, 'Applications'));
  await mkdir(join(profile, 'quota'), { recursive: true });
  const channels = Object.fromEntries(QUOTA_PROVIDER_DESCRIPTORS.map(({ id }) => [id, false]));
  await writeFile(join(profile, 'quota/preferences.json'), JSON.stringify({ channels }));
  const prefs = join(profile, 'desktop-prefs.json');
  await writeFile(prefs, JSON.stringify({ openAtLogin: false, launchHidden: true, localePreference: 'ja' }));
  const prices = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ exact: { [SEEDED_CODEX.model]: { input: 2, output: 10 } } }));
  });
  prices.listen(0, '127.0.0.1');
  await once(prices, 'listening');
  const env = {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, CFFIXED_USER_HOME: home, TMPDIR: root,
    XDG_CONFIG_HOME: join(home, '.config'), AI_USAGE_CODEX_HOME: join(home, '.codex'),
    QUOTERN_DEV_ISOLATED: '1', QUOTERN_DATA_DIR: data, QUOTERN_CONFIG_HOME: join(root, 'config'),
    QUOTERN_DESKTOP_USER_DATA: profile, TUD_PRICING_URL: 'http://127.0.0.1:' + prices.address().port + '/prices.json',
  };
  const controller = new AbortController();
  const abort = () => controller.abort(Error('Upgrade test interrupted'));
  process.on('SIGTERM', abort);
  process.on('SIGINT', abort);
  const log = await open(join(root, 'host.log'), 'w');
  const ownerFile = join(data, 'tud.pid'), heartbeat = join(data, 'tud.heartbeat');
  let passed = false;
  const rounds = [];

  async function launch(expected, interrupt = false) {
    controller.signal.throwIfAborted();
    // No main WebView or ordinary user profile. The test never uses Launch Services
    // to open the default installation and only addresses this process group.
    const started = Date.now();
    const child = spawn(join(app, 'Contents/MacOS/Quotern'), ['--hidden'],
      { env, cwd: root, detached: true, stdio: ['ignore', log.fd, log.fd] });
    await once(child, 'spawn');
    const groupAlive = () => {
      try { process.kill(-child.pid, 0); return true; }
      catch (e) { if (e.code === 'ESRCH') return false; throw e; }
    };
    async function waitForExit(ms) {
      const end = Date.now() + ms;
      while (groupAlive() && Date.now() < end) await delay(100);
      return !groupAlive();
    }
    async function ready(notBefore, prior) {
      const deadline = Date.now() + 65_000;
      do {
        await delay(200, null, { signal: controller.signal });
        assert.equal(child.exitCode, null, 'Packaged host exited early');
        try {
          const owner = await json(ownerFile);
          if (owner.pid === prior || (await json(heartbeat)).pid !== owner.pid) continue;
          assert.equal(owner.kind, 'desktop');
          assert.ok(Number.isSafeInteger(owner.pid) && owner.pid > 1);
          const files = (await json(join(data, 'cursors.json'))).codex?.files;
          if (files?.[session]?.offset !== (await readFile(session)).length) continue;
          // A persisted cursor can already be at EOF before startup begins.
          // Require this run's completed sync, including after a sidecar crash.
          const events = (await readFile(join(data, 'logs/sync.log'), 'utf8')).split('\n').slice(0, -1);
          const done = events.some(line => {
            const event = JSON.parse(line);
            return event.event === 'signal_sync_done' && event.reason === 'startup' && Date.parse(event.ts) >= notBefore;
          });
          if (!done) continue;
          const { stdout } = await exec('/bin/ps', ['-o', 'ppid=,pgid=,comm=', '-p', String(owner.pid)]);
          const match = stdout.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
          assert.equal(Number(match?.[1]), child.pid);
          assert.equal(Number(match?.[2]), child.pid);
          assert.equal(match[3], join(app, 'Contents/MacOS/quotern-node'));
          return owner.pid;
        } catch (e) { if (e.code !== 'ENOENT') throw e; }
      } while (Date.now() < deadline);
      throw Error('Packaged runtime did not acquire ownership and collect the fixture');
    }
    try {
      const owner = await ready(started);
      let replacement;
      if (interrupt) {
        const interrupted = Date.now();
        process.kill(owner, 'SIGKILL');
        replacement = await ready(interrupted, owner);
      }
      await exec('/usr/bin/osascript', ['-l', 'JavaScript', driver, 'quit', String(child.pid), app], { timeout: 15_000 });
      assert.ok(await waitForExit(30_000), 'Packaged processes remained after Quit');
      assert.equal(child.exitCode, 0);
      assert.ok(!existsSync(ownerFile) && !existsSync(heartbeat), 'Runtime state remained after Quit');
      const settings = await json(prefs);
      assert.equal(settings.localePreference, 'ja');
      assert.equal(settings.openAtLogin, false);
      const rows = new Map();
      const months = new Set([start.toISOString().slice(0, 7), new Date(start.getTime() + 60_000).toISOString().slice(0, 7)]);
      for (const month of months) {
        const file = join(data, 'queue', month + '.jsonl');
        if (!existsSync(file)) continue;
        for (const line of (await readFile(file, 'utf8')).trim().split('\n')) {
          const row = JSON.parse(line);
          assert.equal(row.source, 'codex');
          rows.set(JSON.stringify([row.collector, row.model, row.project, row.hour_start]), row.total_tokens);
        }
      }
      const tokens = [...rows.values()].reduce((sum, value) => sum + value, 0);
      assert.equal(tokens, expected);
      rounds.push({ host: child.pid, owner, replacement, tokens });
    } finally {
      if (groupAlive()) {
        process.kill(-child.pid, 'SIGTERM');
        if (!await waitForExit(5000)) {
          process.kill(-child.pid, 'SIGKILL');
          assert.ok(await waitForExit(5000), 'Upgrade test process group remained');
        }
      }
    }
  }

  try {
    await exec('/usr/bin/ditto', [previous, app]);
    assert.equal(await digest(app), before.sha256);
    await launch(initial);
    await rename(app, join(root, 'previous.app'));
    await exec('/usr/bin/ditto', [candidate, app]);
    assert.equal(await digest(app), after.sha256);
    await launch(initial);
    const timestamp = new Date(start.getTime() + 60_000).toISOString();
    await appendFile(session, JSON.stringify({ type: 'event_msg', timestamp, payload: { type: 'token_count',
      info: { model: SEEDED_CODEX.model, last_token_usage: { input_tokens: 15, output_tokens: 2, total_tokens: 17 } } } }) + '\n');
    await launch(initial + 17, true);
    await launch(initial + 17);
    passed = true;
    console.log(JSON.stringify({ architecture: process.arch, before, after, rounds, cleanExit: true }));
  } finally {
    process.off('SIGTERM', abort);
    process.off('SIGINT', abort);
    prices.close();
    await log.close();
    if (passed) await rm(root, { recursive: true, force: true });
    else console.error('Upgrade diagnostics:', root);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
