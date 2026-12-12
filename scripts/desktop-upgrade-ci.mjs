import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { hashFile, verifyWindowsPayload } from './release-artifacts.mjs';
import { launchProbe, wait } from '../apps/desktop/scripts/desktop-cdp.mjs';
import { seedCodexSession, SEEDED_CODEX } from '../packages/core/test/platform-fixtures.ts';
import { QUOTA_PROVIDER_DESCRIPTORS } from '../packages/core/src/quota/shared/provider-descriptors.ts';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const baseline = '1.1.2';
const digests = {
  'mac-arm64.zip': '8023d4ba569821cc8821f3af2cc3863ff1f19d85a0e0be0b6231a911d7d9a3bf',
  'mac-x64.zip': 'fd31a1d49f99cbb5746a16cfe2e6cc56d4d371439ec46084b8a8f3bc94372f3b',
  'win-arm64-setup.exe': '0d10b5e3184f5e2a26e98e4a999f673f84dcbba669d9c20ab620f4e818aace4b',
  'win-x64-setup.exe': '110de2b58faca29c2b286aed2ba0694d4bd8a07a86f04dfba6e3a6cf222e663e',
};

const sha256 = file => hashFile(file, 'sha256', 'hex');

async function previousPackage(work) {
  const suffix = process.platform === 'win32' ? 'win-' + process.arch + '-setup.exe' : 'mac-' + process.arch + '.zip';
  assert.ok(Object.hasOwn(digests, suffix));
  const name = 'Quotern-' + baseline + '-' + suffix;
  const file = join(work, name);
  const response = await fetch('https://github.com/yuhengqin/Quotern/releases/download/v' + baseline + '/' + name, {
    signal: AbortSignal.timeout(180_000),
  });
  assert.ok(response.ok && response.body, '历史安装包下载失败，HTTP ' + response.status);
  await pipeline(response.body, createWriteStream(file, { flag: 'wx' }));
  assert.equal(await sha256(file), digests[suffix], '历史安装包校验失败');
  return file;
}

async function macOS(work, oldPackage) {
  const previous = join(work, 'previous');
  const candidate = join(work, 'candidate');
  await exec('/usr/bin/ditto', ['-x', '-k', oldPackage, previous]);
  const run = async args => {
    const { stdout } = await exec(process.execPath, args, { cwd: root, maxBuffer: 32 << 20, timeout: 45 * 60_000 });
    console.log(stdout.trim());
  };
  await run(['scripts/release-macos.mjs', '--mode', 'adhoc', '--arch', process.arch, '--build-only', '--dir', candidate]);
  const app = join(candidate, process.arch === 'x64' ? 'mac' : 'mac-arm64', 'Quotern.app');
  await run(['--experimental-strip-types', 'scripts/macos-packaged-upgrade.mjs', join(previous, 'Quotern.app'), app]);
}

async function windows(work, oldSetup) {
  const desktop = join(root, 'apps/desktop');
  const { version } = await readJson(join(desktop, 'package.json'));
  const prefix = join(desktop, 'release', version, 'Quotern-' + version + '-win-' + process.arch);
  const register = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Quotern';
  const install = async (setup, expected, update = false) => {
    const args = ['/S', '/P', '/NS', '/CurrentUser'];
    if (update) args.push('/UPDATE');
    await exec(setup, args, { timeout: 180_000 });
    const { stdout } = await exec('reg.exe', ['query', register]);
    const location = stdout.match(/InstallLocation\s+REG_SZ\s+([^\r\n]+)/i)?.[1]?.trim();
    assert.ok(location, '未找到当前用户的安装目录');
    assert.equal(stdout.match(/DisplayVersion\s+REG_SZ\s+([^\r\n]+)/i)?.[1]?.trim(), expected);
    return resolve(location.replace(/^"|"$/g, ''));
  };

  // 安装程序会写注册表。只在空白托管运行器上执行，不能覆盖原有安装。
  assert.ok(!existsSync(join(process.env.LOCALAPPDATA, 'Quotern')), '运行器已经安装 Quotern');
  const home = join(work, 'home'), profile = join(work, 'profile'), data = join(work, 'data');
  const start = new Date(Date.now() - 120_000);
  await seedCodexSession(home, start);
  await mkdir(join(profile, 'quota'), { recursive: true });
  const channels = Object.fromEntries(QUOTA_PROVIDER_DESCRIPTORS.map(({ id }) => [id, false]));
  await writeFile(join(profile, 'quota/preferences.json'), JSON.stringify({ channels }));
  const prefs = join(profile, 'desktop-prefs.json');
  await writeFile(prefs, JSON.stringify({ localePreference: 'ja', openAtLogin: false }));
  const ownerFile = join(data, 'tud.pid'), heartbeatFile = join(data, 'tud.heartbeat');
  const locks = ['.data-transaction.lock', '.runtime-owner.lock', 'config.json.lock'];
  const remainingLocks = () => locks.filter(name => existsSync(join(data, name)));

  async function readUsage(executable, stage, expected) {
    const webview = join(work, stage, 'webview');
    const temporary = join(work, stage, 'tmp');
    const browserLog = join(temporary, 'webview2.log');
    await mkdir(temporary, { recursive: true });
    // Server 2022 uses its normal interactive account. Only the Windows 11
    // runner requires a lower integrity level for its WebView2 environment.
    const direct = process.arch === 'x64';
    const launcher = direct ? executable : join(process.env.RUNNER_TEMP, 'windows-upgrade-launch.exe');
    const started = Date.now();
    const probe = await launchProbe(launcher, join(work, stage), {
      webview2: true, args: direct ? [] : [executable],
      prepare(env) {
        delete env.PORTABLE_EXECUTABLE_FILE;
        // This is an empty hosted Windows account. Let the OS locate its installed
        // WebView2 runtime normally, while keeping application state in the fixture.
        for (const key of ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) env[key] = process.env[key];
        env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS += ' --enable-logging --log-level=2 --log-file="' + browserLog + '"';
        Object.assign(env, {
          TMP: temporary, TEMP: temporary,
          QUOTERN_CONFIG_HOME: join(work, 'config'), QUOTERN_DESKTOP_USER_DATA: profile,
          QUOTERN_DATA_DIR: data, AI_USAGE_CODEX_HOME: join(home, '.codex'),
        });
      },
    });
    try {
      const page = await probe.connect(target => {
        const url = URL.parse(target.url);
        return url?.hostname === 'tauri.localhost' && !url.searchParams.has('view');
      }, { timeoutMs: 60_000 });
      const deadline = Date.now() + 60_000;
      let actual;
      do {
        actual = await page.evaluate(`(async () => {
          if (!window.tud?.api) return null;
          const get = path => window.tud.api.request('/functions/tud-' + path + '?days=7&sources=codex');
          const [total, list] = await Promise.all([get('usage-summary'), get('session-list')]);
          return [total.body?.data?.totalTokens, list.body?.data?.sessions?.[0]?.tokens];
        })()`);
        if (actual?.every(value => value === expected)) break;
        await wait(250);
      } while (Date.now() < deadline);
      assert.deepEqual(actual, [expected, expected], stage);
      const owner = await readJson(ownerFile), heartbeat = await readJson(heartbeatFile);
      assert.equal(owner.kind, 'desktop');
      assert.equal(heartbeat.pid, owner.pid);
      assert.ok(heartbeat.at >= started, stage + ' 未写入本次启动的心跳');
    } catch (error) {
      console.error(JSON.stringify({ stage, webviewStarted: existsSync(join(webview, 'EBWebView')),
        portFile: existsSync(join(webview, 'EBWebView', 'DevToolsActivePort')),
        configured: existsSync(join(data, 'config.json')), syncFile: existsSync(join(data, 'sync.done')),
        owner: existsSync(ownerFile), heartbeat: existsSync(heartbeatFile), locks: remainingLocks() }));
      // Print error locations and numeric codes only. Never log page content or command lines.
      if (existsSync(browserLog)) {
        const log = await readFile(browserLog, 'utf8').catch(e => {
          console.error('WebView2 log unreadable:', e.code);
          return '';
        });
        const errors = log.split(/\r?\n/).flatMap(line => {
          const source = line.match(/(?:ERROR|FATAL):([\w.\\/-]+\(\d+\))/)?.[1];
          return source ? [[source, line.match(/0x[0-9a-f]{4,8}/i)?.[0]]] : [];
        });
        console.error(JSON.stringify({ browserErrors: errors.slice(-10) }));
      }
      const details = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
        $root = [int]$env:QUOTERN_TEST_LAUNCHER
        $apps = @(Get-CimInstance Win32_Process -Filter "Name='Quotern.exe' OR Name='quotern-node.exe' OR ParentProcessId=$root")
        $hostIds = @($root) + @($apps.ProcessId)
        $views = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" |
          Where-Object { $_.ParentProcessId -in $hostIds -or $_.CommandLine -like "*$env:QUOTERN_TEST_WEBVIEW*" })
        [PSCustomObject]@{
          Host = @($apps | Where-Object { $_.Name -eq 'Quotern.exe' -and ($_.ProcessId -eq $root -or $_.ParentProcessId -in $hostIds) }).Count
          WebViewVersion = @((Get-Item (Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft/EdgeWebView/Application/*/msedgewebview2.exe') -ErrorAction SilentlyContinue).VersionInfo.FileVersion)
          Runtimes = @($apps | Where-Object { $_.Name -eq 'quotern-node.exe' -and $_.ParentProcessId -in $hostIds }).Count
          WebViews = $views.Count
          Renderers = @($views | Where-Object { $_.CommandLine -match '--type=renderer' }).Count
          WithPort = @($views | Where-Object { $_.CommandLine -match '--remote-debugging-port=' }).Count
        } | ConvertTo-Json -Compress
      `], { env: { ...process.env, QUOTERN_TEST_WEBVIEW: webview, QUOTERN_TEST_LAUNCHER: String(probe.child.pid) }, timeout: 15_000 })
        .catch(e => ({ stdout: 'WebView2 diagnostics unavailable: ' + e.code }));
      console.error(details.stdout.trim());
      throw error;
    } finally {
      await probe.close();
    }
    assert.equal(probe.child.exitCode, 0, stage + ' 退出失败');
    assert.ok(!existsSync(ownerFile) && !existsSync(heartbeatFile), stage + ' 有采集状态残留');
    assert.deepEqual(remainingLocks(), [], stage + ' 退出后仍占用数据目录');
    assert.equal((await readJson(prefs)).localePreference, 'ja');
    console.log(JSON.stringify({ stage, tokens: expected, cleanExit: true }));
  }

  const initial = SEEDED_CODEX.inputTokens + SEEDED_CODEX.outputTokens;
  const installed = await install(oldSetup, baseline);
  await verifyWindowsPayload(oldSetup, installed, join(work, 'previous-files'));
  const exe = join(installed, 'Quotern.exe');
  const runtime = join(installed, 'node/quotern-desktop-runtime.cjs');
  const before = await sha256(runtime);
  await readUsage(exe, 'previous', initial);
  execFileSync('cmd.exe', ['/d', '/c', 'corepack pnpm build:desktop:win'], { cwd: root, stdio: 'inherit' });
  assert.equal(await install(prefix + '-setup.exe', version, true), installed);
  const after = await sha256(runtime);
  assert.notEqual(after, before);
  const triple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  const build = join(process.env.CARGO_TARGET_DIR ?? join(desktop, 'src-tauri/target'), triple, 'release');
  await verifyWindowsPayload(prefix + '-setup.exe', installed, join(work, 'installed-files'));
  await verifyWindowsPayload(prefix + '-portable.exe', build, join(work, 'portable-files'));
  assert.equal(await sha256(join(installed, 'quotern-node.exe')), await sha256(join(build, 'quotern-node.exe')));
  assert.equal(after, await sha256(join(build, 'node/quotern-desktop-runtime.cjs')));
  await readUsage(exe, 'upgrade', initial);
  const session = join(home, '.codex/sessions', ...start.toISOString().slice(0, 10).split('-'), 'rollout-seed.jsonl');
  await appendFile(session, JSON.stringify({ type: 'event_msg', timestamp: new Date(start.getTime() + 60_000).toISOString(),
    payload: { type: 'token_count', info: { model: SEEDED_CODEX.model, last_token_usage: {
      input_tokens: 15, output_tokens: 2, total_tokens: 17,
    } } } }) + '\n');
  await readUsage(exe, 'restart', initial + 17);
  await readUsage(prefix + '-portable.exe', 'portable', initial + 17);
}

assert.ok(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted',
  '仅允许在 GitHub 托管的临时运行器上安装和替换历史版本');
assert.ok(['darwin', 'win32'].includes(process.platform));
assert.equal(process.arch, process.env.RUNNER_ARCH?.toLowerCase(), '需要本机架构的 Node');
const work = await mkdtemp(join(process.platform === 'win32' ? process.env.LOCALAPPDATA : process.env.RUNNER_TEMP, 'quotern-upgrade-'));
console.log(JSON.stringify({ platform: process.platform, arch: process.arch, commit: process.env.GITHUB_SHA, baseline }));
await (process.platform === 'win32' ? windows : macOS)(work, await previousPackage(work));
