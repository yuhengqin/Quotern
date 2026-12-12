import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import yaml from 'js-yaml';
import { macosBuildEnvironment, macosTauriArgs } from './macos-release-policy.mjs';
import { launchProbe } from '../apps/desktop/scripts/desktop-cdp.mjs';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
test('CI and release verification install fresh dependencies instead of restoring a global virtual store', async () => {
  for (const file of ['.github/workflows/ci.yml', '.github/workflows/desktop-upgrade.yml', '.github/workflows/release-desktop.yml']) {
    const workflow = yaml.load(await read(file));
    for (const [name, job] of Object.entries(workflow.jobs)) {
      for (const step of job.steps) {
        if (step.uses?.startsWith('actions/setup-node@')) assert.equal(step.with?.cache, undefined, `${file}: ${name} must not restore cached dependency graphs`);
        assert(!step.uses?.startsWith('actions/cache@'), `${file}: ${name} must install platform dependencies from a fresh store`);
      }
    }
  }
});

test('安装升级验收只允许手动执行，覆盖四种原生运行器，不发布安装包', async () => {
  const workflow = yaml.load(await read('.github/workflows/desktop-upgrade.yml'));
  assert.equal(workflow.on, 'workflow_dispatch');
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  const job = workflow.jobs['native-upgrade'];
  assert.deepEqual(new Set(job.strategy.matrix.os), new Set(['macos-latest', 'macos-15-intel', 'windows-2022', 'windows-11-arm']));
  const ci = yaml.load(await read('.github/workflows/ci.yml'));
  assert.ok(ci.jobs['build-and-test'].strategy.matrix.os.includes('windows-latest'));
  assert.equal(job['runs-on'], '${{ matrix.os }}');
  assert.equal(job.strategy['fail-fast'], false);
  assert.equal(job.steps.find(step => step.uses?.startsWith('actions/checkout@')).with['persist-credentials'], false);
  assert.ok(job.steps.some(step => step.run?.includes('scripts/desktop-upgrade-ci.mjs')));
  assert.doesNotMatch(JSON.stringify(workflow), /secrets\.|upload-artifact|gh release|release:desktop:/);
  const script = await read('scripts/desktop-upgrade-ci.mjs');
  const previous = script.indexOf("await readUsage(exe, 'previous'");
  const build = script.indexOf('corepack pnpm build:desktop:win');
  const upgrade = script.indexOf("await readUsage(exe, 'upgrade'");
  assert.ok(previous >= 0 && previous < build && build < upgrade);
  assert.doesNotMatch(JSON.stringify(workflow), /build:desktop:win/);
  const launcher = job.steps.find(step => step.run?.includes('windows-upgrade-launch.c'));
  assert.equal(launcher.if, "matrix.os == 'windows-11-arm'");
  assert.match(launcher.run, /Set-Location \$env:RUNNER_TEMP/);
  assert.match(script, /launchProbe\(launcher,/);
});

test('WebView2 discovery waits for the isolated profile and omits query details on failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-upgrade-probe-'));
  const fixture = String.raw`
    const { mkdirSync, writeFileSync } = require('node:fs');
    const { join } = require('node:path');
    const profile = join(process.env.WEBVIEW2_USER_DATA_FOLDER, 'EBWebView');
    const server = require('node:http').createServer((_req, res) => {
      res.setHeader('Connection', 'close');
      res.end(JSON.stringify([{ type: 'page', url: 'http://tauri.localhost/?sessionId=fixture-private' }]));
      server.close();
    });
    server.listen(0, '127.0.0.1', () => {
      mkdirSync(profile);
      writeFileSync(join(profile, 'DevToolsActivePort'), server.address().port + '\r\n/devtools/browser/example');
    });
  `;
  const probe = await launchProbe(process.execPath, dir, { webview2: true, args: ['-e', fixture] });
  try {
    let found;
    await assert.rejects(probe.connect(page => { found = page; return false; }), error =>
      error.message.includes('http://tauri.localhost') && !error.message.includes('fixture-private'));
    assert.equal(found.type, 'page');
    assert.equal(probe.child.exitCode, 0);
  } finally {
    await probe.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('desktop releases default to verification and limit write access to explicit draft publication', async () => {
  const workflow = yaml.load(await read('.github/workflows/release-desktop.yml'));
  assert.equal(workflow.on.workflow_dispatch.inputs.publish.default, false);
  assert.equal(workflow.permissions.contents, 'read');
  const writes = Object.entries(workflow.jobs).filter(([, job]) => job.permissions?.contents === 'write');
  assert.equal(writes.length, 1);
  const [name, job] = writes[0];
  assert.equal(name, 'draft');
  for (const constraint of ['workflow_dispatch', 'inputs.publish', 'refs/tags/']) assert(job.if.includes(constraint));
  assert.deepEqual(job.needs, ['preflight', 'assemble']);
  const commands = job.steps.map(step => step.run ?? '').join('\n');
  assert.match(commands, /--draft/);
  assert.match(commands, /--notes-file "\$notes_file"/);
  assert.match(commands, /notes_file="\$GITHUB_WORKSPACE\/docs\/release-notes\/\$RELEASE_TAG\.md"/);
  assert.match(commands, /test -s "\$notes_file"/);
  assert.doesNotMatch(commands, /--generate-notes/);
  assert.doesNotMatch(commands, /--clobber|--draft=false|--draft false/);
  assert.deepEqual(workflow.jobs.assemble.needs, ['preflight', 'windows', 'macos', 'source']);
});

test('platform jobs verify before uploading and macOS always removes its temporary keychain', async () => {
  const workflow = yaml.load(await read('.github/workflows/release-desktop.yml'));
  for (const [name, command] of [['windows', 'release:desktop:win'], ['macos', 'release:desktop:mac']]) {
    const steps = workflow.jobs[name].steps;
    const verify = steps.findIndex(step => step.run?.includes(command));
    const upload = steps.findIndex(step => step.uses?.startsWith('actions/upload-artifact@'));
    assert(verify >= 0 && upload > verify, `${name} must verify before upload`);
    assert.equal(steps[upload].with['if-no-files-found'], 'error');
    assert(!steps[upload].with.path.trim().endsWith('/'), 'Upload explicit assets, not the entire unpacked directory');
  }
  const cleanup = workflow.jobs.macos.steps.find(step => step.name === 'Remove signing keychain');
  assert(cleanup.if.includes('always()'));
  assert.match(cleanup.run, /delete-keychain/);
  assert(workflow.jobs.source.steps.some(step => step.run?.includes('check:source-archive')));
});

test('ad-hoc workflow runs without Apple secrets and keeps signed selection explicit through assembly', async () => {
  const workflow = yaml.load(await read('.github/workflows/release-desktop.yml'));
  const selection = workflow.on.workflow_dispatch.inputs.macos_signing;
  assert.equal(selection.default, 'adhoc');
  assert.deepEqual(selection.options, ['adhoc', 'signed']);
  const signing = workflow.jobs.macos.steps.find(step => step.name === 'Import Developer ID certificate into a temporary keychain');
  assert(signing.if.includes("== 'signed'"));
  const cleanup = workflow.jobs.macos.steps.find(step => step.name === 'Remove signing keychain');
  assert(cleanup.if.includes("== 'signed'"));
  const preflight = workflow.jobs.preflight.steps.find(step => step.id === 'source');
  assert.equal(preflight.env.MACOS_MODE, "${{ inputs.macos_signing || 'adhoc' }}");
  assert.match(preflight.run, /--macos-mode/);
  const assemble = workflow.jobs.assemble.steps.find(step => step.name?.startsWith('Revalidate'));
  assert.match(assemble.run, /--macos-mode/);
  const mac = JSON.parse(await read('apps/desktop/package.json'));
  assert.match(mac.scripts['build:mac'], /--mode adhoc/);
  assert.match(mac.scripts['build:mac:signed'], /--mode signed/);
});

test('desktop packaging uses Tauri targets and does not directly publish', async () => {
  const desktop = JSON.parse(await read('apps/desktop/package.json'));
  for (const [name, command] of Object.entries(desktop.scripts)) {
    assert.doesNotMatch(command, /electron-builder|--publish\s+(?:always|onTag)/, name);
  }
  const config = JSON.parse(await read('apps/desktop/src-tauri/tauri.conf.json'));
  assert.deepEqual(config.bundle.targets, ['nsis', 'app', 'dmg']);
  assert.deepEqual(config.bundle.externalBin, ['binaries/quotern-node']);
  for (const [arch, target] of [['x64', 'x86_64-apple-darwin'], ['arm64', 'aarch64-apple-darwin']]) {
    for (const mode of ['adhoc', 'signed']) {
      const args = macosTauriArgs(mode, arch, 'Developer ID Application: Example');
      assert.deepEqual(args.slice(0, 5), ['bundle', '--target', target, '--bundles', 'app,dmg']);
      const bundle = JSON.parse(args[6]).bundle;
      assert.equal(bundle.macOS.signingIdentity, mode === 'adhoc' ? '-' : 'Developer ID Application: Example');
      assert.equal(bundle.createUpdaterArtifacts, mode === 'signed');
    }
  }
  assert.throws(() => macosTauriArgs('signed', 'x64', '-'));
  assert.throws(() => macosBuildEnvironment({}, 'signed'));
  const windows = await read('scripts/release-windows.mjs');
  assert.match(windows, /x86_64-pc-windows-msvc/);
  assert.match(windows, /aarch64-pc-windows-msvc/);
  assert.match(windows, /'--bundles','nsis'/);
  assert.match(windows, /Supply both updater signing keys/);
  for (const file of ['scripts/release-macos.mjs', 'scripts/release-windows.mjs', 'apps/desktop/scripts/run-tauri.mjs']) {
    assert.doesNotMatch(await read(file), /gh\s+release\s+(?:create|upload)|--publish\s+(?:always|onTag)/, file);
  }
});

test('the Windows portable wrapper includes the same runtime resources as the installer', async () => {
  const config = JSON.parse(await read('apps/desktop/src-tauri/tauri.conf.json'));
  assert.equal(config.bundle.resources['../out/sidecar/'], 'node/');
  const build = await read('scripts/release-windows.mjs');
  assert.match(build, /NODE_RESOURCES=.+['"]out\/sidecar['"]/);
  const portable = await read('apps/desktop/scripts/portable.nsi');
  assert.match(portable, /^\s*File "\$\{HOST_DIR\}\\quotern-node\.exe"/m);
  assert.match(portable, /^\s*File \/r "\$\{NODE_RESOURCES\}\\\*"/m);
});

test('the packaged renderer can connect to the pricing exchange rate service', async () => {
  const config = JSON.parse(await read('apps/desktop/src-tauri/tauri.conf.json'));
  const connect = config.app.security.csp.split(';').map(rule => rule.trim()).find(rule => rule.startsWith('connect-src '));
  assert.ok(connect?.split(/\s+/).includes('https://api.frankfurter.dev'));
});
