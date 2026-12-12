import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';

const outputDir = process.env.QUOTERN_CLI_TEST_DIST ?? '../dist';
const {
  buildLinuxUnit,
  isLinuxAutostartRegistered,
  registerLinuxAutostart,
  systemdQuote,
} = await import(`${outputDir}/service-linux.js`);

function restoreEnv(name, value) {
  if (value == null) delete process.env[name];
  else process.env[name] = value;
}

async function linuxServiceFixture(t, failAction) {
  const root = await mkdtemp(join(tmpdir(), 'quotern-linux-service-'));
  const fakeBin = join(root, 'bin');
  const configHome = join(root, 'config');
  const unitPath = join(configHome, 'systemd', 'user', 'quotern.service');
  const previousEnv = {
    path: process.env.PATH,
    configHome: process.env.XDG_CONFIG_HOME,
    failAction: process.env.QUOTERN_TEST_FAIL_ACTION,
    unitPath: process.env.QUOTERN_TEST_UNIT_PATH,
  };
  t.after(async () => {
    restoreEnv('PATH', previousEnv.path);
    restoreEnv('XDG_CONFIG_HOME', previousEnv.configHome);
    restoreEnv('QUOTERN_TEST_FAIL_ACTION', previousEnv.failAction);
    restoreEnv('QUOTERN_TEST_UNIT_PATH', previousEnv.unitPath);
    await rm(root, { recursive: true, force: true });
  });

  await mkdir(fakeBin, { recursive: true });
  await writeFile(
    join(fakeBin, 'systemctl'),
    `#!/bin/sh
action="$2"
if [ "$QUOTERN_TEST_FAIL_ACTION" = "is-enabled" ] && [ "$action" = "is-enabled" ]; then
  exit 1
fi
if [ "$QUOTERN_TEST_FAIL_ACTION" = "enable" ] && [ "$action" = "enable" ]; then
  echo "simulated enable failure" >&2
  exit 1
fi
if [ "$QUOTERN_TEST_FAIL_ACTION" = "daemon-reload" ] && [ "$action" = "daemon-reload" ] && [ -f "$QUOTERN_TEST_UNIT_PATH" ]; then
  echo "simulated reload failure" >&2
  exit 1
fi
exit 0
`,
    { encoding: 'utf8', mode: 0o755 },
  );

  process.env.PATH = `${fakeBin}${delimiter}${previousEnv.path ?? ''}`;
  process.env.XDG_CONFIG_HOME = configHome;
  process.env.QUOTERN_TEST_FAIL_ACTION = failAction;
  process.env.QUOTERN_TEST_UNIT_PATH = unitPath;
  return { dataDir: join(root, 'data'), unitPath };
}

test('buildLinuxUnit writes ExecStart, Restart, and log paths', () => {
  const unit = buildLinuxUnit(
    '/usr/bin/node',
    ['/usr/lib/node_modules/quotern/bin/quotern.js', 'start'],
    '/home/dev',
    '/home/dev/.quotern/logs/daemon.log',
  );

  assert.match(
    unit,
    /ExecStart=\/usr\/bin\/node \/usr\/lib\/node_modules\/quotern\/bin\/quotern\.js start/,
  );
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^RestartSec=3$/m);
  assert.match(unit, /^WorkingDirectory=\/home\/dev$/m);
  assert.match(unit, /^Environment=HOME=\/home\/dev$/m);
  assert.doesNotMatch(unit, /^Environment=(?:LANG|LC_ALL)=/m);
  assert.match(unit, /StandardOutput=append:\/home\/dev\/\.quotern\/logs\/daemon\.log/);
  assert.match(unit, /StandardError=append:\/home\/dev\/\.quotern\/logs\/daemon\.log/);
  assert.match(unit, /^WantedBy=default\.target$/m);
  assert.match(unit, /\/home\/dev\/\.local\/bin/);
});

test('buildLinuxUnit quotes command arguments and assignments but keeps paths literal', () => {
  assert.equal(systemdQuote('/usr/bin/node'), '/usr/bin/node');
  assert.equal(systemdQuote('/home/foo bar/node'), '"/home/foo bar/node"');
  assert.equal(systemdQuote('/tmp/100%ready/node'), '"/tmp/100%%ready/node"');

  const home = '/home/用户 100%h';
  const unit = buildLinuxUnit(
    `${home}/node`, [`${home}/quotern.js`, 'start'], home, `${home}/.quotern/logs/daemon.log`,
  );
  const lines = unit.split('\n');
  assert.ok(lines.includes('ExecStart="/home/用户 100%%h/node" "/home/用户 100%%h/quotern.js" start'));
  assert.ok(lines.includes('Environment="HOME=/home/用户 100%%h"'));
  assert.match(unit, /^Environment="PATH=\/home\/用户 100%%h:.*\/home\/用户 100%%h\/\.local\/bin:.*"$/m);
  assert.ok(lines.includes('WorkingDirectory=/home/用户 100%%h'));
  assert.ok(lines.includes('StandardOutput=append:/home/用户 100%%h/.quotern/logs/daemon.log'));
  assert.ok(lines.includes('StandardError=append:/home/用户 100%%h/.quotern/logs/daemon.log'));
});

test('systemd accepts working and log paths', { skip: process.platform !== 'linux' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'quotern-verify-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'basic.target'), '[Unit]\nDescription=Test target\n');
  const units = [];
  for (const name of ['plain', 'with space', '用户', '100%h', 'log-only']) {
    const home = join(root, name);
    await mkdir(home);
    const unit = join(root, `quotern-${units.length}.service`);
    const log = join(home, name === 'log-only' ? '日志 100%h.log' : 'daemon.log');
    await writeFile(unit, buildLinuxUnit(process.execPath, [join(home, 'quotern.js'), 'start'], home, log));
    units.push(unit);
  }

  const result = spawnSync('systemd-analyze', ['--user', 'verify', ...units], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: root, XDG_RUNTIME_DIR: root, SYSTEMD_UNIT_PATH: root, LC_ALL: 'C' },
    timeout: 10_000,
  });
  if (result.error?.code === 'ENOENT') return t.skip('systemd-analyze unavailable');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  // Invalid append paths can be ignored with just a warning on stderr.
  assert.doesNotMatch(result.stderr, /WorkingDirectory|StandardOutput|StandardError|path is not absolute/i);
});

test(
  'isLinuxAutostartRegistered checks whether systemd enabled the unit',
  { skip: process.platform === 'win32' },
  async (t) => {
    const fixture = await linuxServiceFixture(t, 'is-enabled');
    await mkdir(dirname(fixture.unitPath), { recursive: true });
    await writeFile(fixture.unitPath, '[Unit]\nDescription=Quotern CLI\n', 'utf8');

    assert.equal(await isLinuxAutostartRegistered(), false);
    process.env.QUOTERN_TEST_FAIL_ACTION = '';
    assert.equal(await isLinuxAutostartRegistered(), true);
  },
);

test(
  'registerLinuxAutostart removes the unit when enable fails',
  { skip: process.platform === 'win32' },
  async (t) => {
    const fixture = await linuxServiceFixture(t, 'enable');

    await assert.rejects(
      registerLinuxAutostart('/tmp/quotern.js', fixture.dataDir),
      /注册 Linux 自启失败: simulated enable failure/,
    );

    assert.equal(existsSync(fixture.unitPath), false);
    assert.equal(await isLinuxAutostartRegistered(), false);
  },
);

test(
  'registerLinuxAutostart removes the unit when daemon-reload fails',
  { skip: process.platform === 'win32' },
  async (t) => {
    const fixture = await linuxServiceFixture(t, 'daemon-reload');

    await assert.rejects(
      registerLinuxAutostart('/tmp/quotern.js', fixture.dataDir),
      /注册 Linux 自启失败（daemon-reload）: simulated reload failure/,
    );

    assert.equal(existsSync(fixture.unitPath), false);
    assert.equal(await isLinuxAutostartRegistered(), false);
  },
);
