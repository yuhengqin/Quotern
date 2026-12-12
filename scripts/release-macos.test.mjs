import assert from 'node:assert/strict';
import test from 'node:test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { appleCredentials, assertAppIdentity, assertAdhocIdentity, assertArchitecture, notarizeDmg, signNativeDecoder, verifyNativeArchitecture, verifyMacosArtifacts } from './release-macos.mjs';
import { publicKey, writeMacUpdater } from './release-test-vector.mjs';
import { packagedProcessGroup } from './macos-packaged-process.mjs';

const team = 'ABCDE12345';
test('packaged acceptance requires both the host exit and the disappearance of its isolated group', async t => {
  const child = { pid: 1234, exitCode: null, signalCode: null };
  const checks = ['EPERM', 'ESRCH'];
  const probe = t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(pid, -child.pid);
    assert.equal(signal, 0);
    throw Object.assign(new Error('probe'), { code: checks.shift() });
  });
  const group = packagedProcessGroup(child);
  assert.equal(await group.waitForExit(0), false);
  assert.equal(probe.mock.callCount(), 0);
  child.exitCode = 0;
  assert.equal(await group.waitForExit(0), false);
  assert.equal(await group.waitForExit(0), true);
  await group.cleanup();
  assert.equal(probe.mock.callCount(), 2, 'a confirmed exit must not signal a reused process group');
});

test('packaged cleanup reports denied termination of a live group', async t => {
  assert.throws(() => packagedProcessGroup({ pid: 1 }));
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(pid, -1234);
    if (signal === 0) return true;
    throw Object.assign(new Error('denied'), { code: 'EPERM' });
  });
  await assert.rejects(packagedProcessGroup({ pid: 1234 }).cleanup(), { code: 'EPERM' });
});

test('ad-hoc acceptance rejects unsigned or certificate-signed code', () => {
  assertAdhocIdentity('Signature=adhoc\nTeamIdentifier=not set');
  for (const details of ['code object is not signed at all', `Authority=Developer ID Application: Test (${team})\nTeamIdentifier=${team}`, `Signature=adhoc\nTeamIdentifier=${team}`]) assert.throws(() => assertAdhocIdentity(details), /ad.hoc|team/i);
});

for (const mode of ['adhoc', 'signed']) test(`${mode} verification checks ZIP/DMG mode and only notarizes signed packages`, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'quotern adhoc verification '));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const version = '2.0.0';
  const commit = 'a'.repeat(40);
  for (const arch of ['x64', 'arm64']) {
    const app = join(directory, arch === 'x64' ? 'mac/Quotern.app' : 'mac-arm64/Quotern.app');
    const resources = join(app, 'Contents/Resources');
    await mkdir(join(app, 'Contents/MacOS'), { recursive: true });
    await writeFile(join(app, 'Contents/MacOS/Quotern'), Buffer.from('cffaedfe00000000', 'hex'));
    await writeFile(join(app, 'Contents/MacOS/quotern-node'), Buffer.from('cffaedfe00000000', 'hex'));
    for (const [name, file] of [[`sharp-darwin-${arch}`, 'sharp.node'], [`sharp-libvips-darwin-${arch}`, 'libvips.dylib']]) {
      const libDirectory = join(resources, 'node/node_modules/@img', name, 'lib');
      await mkdir(libDirectory, { recursive: true });
      await writeFile(join(libDirectory, file), Buffer.from('cffaedfe00000000', 'hex'));
    }
    const node = join(resources, 'node');
    await writeFile(join(node, 'release-mode.json'), JSON.stringify({ version, mode }));
    for (const entry of ['quotern-desktop-runtime.cjs', 'sync-worker.cjs', 'session-analysis-worker.cjs']) await writeFile(join(node, entry), 'fixture');
    for (const extension of ['zip', 'dmg']) await writeFile(join(directory, `Quotern-${version}-mac-${arch}.${extension}`), `fixture ${arch} ${extension}`);
  }
  if (mode === 'signed') await writeMacUpdater(directory, version);
  const calls = [];
  let runtimeError;
  let replaceNativeZip = false;
  const command = async (name, args) => {
    calls.push([name, ...args]);
    if (name === process.execPath) {
      assert.match(args.at(-2), /macos-packaged-session\.mjs$/);
      const extraction = calls.findLast(call => call[0] === 'ditto' && call.at(-1).endsWith(process.arch));
      assert.equal(args.at(-1), join(extraction.at(-1), 'Quotern.app'));
      if (runtimeError) throw runtimeError;
      if (replaceNativeZip) await writeFile(join(directory, `Quotern-${version}-mac-${process.arch}.zip`), 'replacement during UI test');
      return { stdout: JSON.stringify({ architecture: process.arch, systemVersion: '26.0', sessionId: 'seed-codex-1', homeTokens: 60, reopenedTokens: 60, detailTokens: 60, cleanExit: true,
        hostPid: 120, sidecarPid: 121, processGroup: [120, 121] }) };
    }
    if (name === 'codesign') return { stdout: '', stderr: args.includes('--display') ? mode === 'adhoc' ? 'Signature=adhoc\nTeamIdentifier=not set' : `Authority=Developer ID Application: Test (${team})\nTeamIdentifier=${team}\nCodeDirectory flags=0x10000(runtime)` : '' };
    if (name === '/usr/libexec/PlistBuddy') return { stdout: args[1].includes('CFBundleExecutable') ? 'Quotern' : version };
    if (name === 'lipo') return { stdout: args.at(-1).includes('arm64') ? 'arm64' : 'x86_64' };
    if (name === 'spctl') return { stdout: '', stderr: '' };
    if (name === 'xcrun') {
      if (args.includes('submit')) return { stdout: '{"id":"fixture-submission","status":"Accepted"}' };
      if (args.includes('staple')) await writeFile(args.at(-1), `${await readFile(args.at(-1), 'utf8')}\nstapled fixture ticket`);
      return { stdout: '', stderr: '' };
    }
    if (name === 'ditto' || (name === 'hdiutil' && args.includes('attach'))) {
      const arch = args.join(' ').includes('arm64') ? 'arm64' : 'x64';
      const target = name === 'ditto' ? args.at(-1) : args[args.indexOf('-mountpoint') + 1];
      await cp(join(directory, arch === 'x64' ? 'mac/Quotern.app' : 'mac-arm64/Quotern.app'), join(target, 'Quotern.app'), { recursive: true });
    } else if (name !== 'hdiutil') throw new Error(`Unexpected command: ${name}`);
    return { stdout: '', stderr: '' };
  };
  const credentials = mode === 'signed' ? { teamId: team, args: ['--keychain-profile', 'fixture'] } : undefined;
  await verifyMacosArtifacts({ dir: directory, mode, version, commit, command, credentials, macosPublicKey: publicKey });
  if (mode === 'adhoc') assert(!calls.some(call => ['xcrun', 'spctl', 'security'].includes(call[0])));
  else assert.equal(calls.filter(call => call.includes('submit')).length, 2);
  assert.equal(calls.filter(call => call.includes('attach')).length, 2);
  assert.equal(calls.filter(call => call[0] === 'codesign' && call.includes('--verify') && /\.(node|dylib)$/.test(call.at(-1))).length, 12);
  const proof = JSON.parse(await readFile(join(directory, 'macos-verification.json'), 'utf8'));
  assert.equal(proof.nativeSession.archive, `Quotern-${version}-mac-${process.arch}.zip`);
  assert.equal(proof.nativeSession.detailTokens, 60);
  assert.equal(proof.notarized, mode === 'signed');
  assert.equal(proof.updatePolicy, mode === 'signed' ? 'automatic' : 'manual');
  assert.equal(proof.checks.includes('stapler'), mode === 'signed');
  const manifest = JSON.parse(await readFile(join(directory, 'mac-artifacts.json'), 'utf8'));
  assert.equal(manifest.files.length, mode === 'signed' ? 16 : 5);
  const before = await readFile(join(directory, 'mac-artifacts.json'));
  const review = { dir: directory, mode, version, commit, command, credentials, macosPublicKey: publicKey, reverify: true };
  await assert.rejects(verifyMacosArtifacts({ ...review, commit: 'b'.repeat(40) }), /commit mismatch/);
  await verifyMacosArtifacts(review);
  assert.deepEqual(await readFile(join(directory, 'mac-artifacts.json')), before);
  assert.equal(calls.filter(call => call.includes('submit')).length, mode === 'signed' ? 2 : 0);
  const staleZip = join(directory, 'Quotern-0.0.0-mac-arm64.zip');
  await writeFile(staleZip, 'previous release');
  await assert.rejects(verifyMacosArtifacts({ dir: directory, mode, version, commit, command, credentials, macosPublicKey: publicKey }), /unexpected release artifact/i);
  await assert.rejects(readFile(join(directory, 'macos-verification.json')), { code: 'ENOENT' });
  await rm(staleZip);
  replaceNativeZip = true;
  await assert.rejects(verifyMacosArtifacts({ dir: directory, mode, version, commit, command, credentials, macosPublicKey: publicKey }), /native session proof/i);
  await assert.rejects(readFile(join(directory, 'macos-verification.json')), { code: 'ENOENT' });
  replaceNativeZip = false;
  runtimeError = new Error('Packaged session failed to quit');
  await assert.rejects(verifyMacosArtifacts({ dir: directory, mode, version, commit, command, credentials, macosPublicKey: publicKey }), /failed to quit/);
  for (const name of ['macos-verification.json', 'mac-artifacts.json']) {
    await assert.rejects(readFile(join(directory, name)), { code: 'ENOENT' });
  }
  // A valid signature must not make a mismatched app package mode acceptable.
  await writeFile(join(directory, 'mac/Quotern.app/Contents/Resources/node/release-mode.json'), JSON.stringify({ version, mode: mode === 'signed' ? 'adhoc' : 'signed' }));
  await assert.rejects(verifyMacosArtifacts({ dir: directory, mode, version, commit, command, credentials, macosPublicKey: publicKey }), /mode|marker/i);
});
test('release signing requires an expected team and one complete notarization identity', () => {
  assert.throws(() => appleCredentials({}), /TEAM/);
  assert.throws(() => appleCredentials({ APPLE_TEAM_ID: team }), /credentials/i);
  assert.throws(() => appleCredentials({ APPLE_TEAM_ID: team, APPLE_ID: 'dev@example.invalid' }), /complete/i);
  assert.deepEqual(appleCredentials({ APPLE_TEAM_ID: team, APPLE_KEYCHAIN_PROFILE: 'release' }).args, ['--keychain-profile', 'release']);
  assert.deepEqual(appleCredentials({ APPLE_TEAM_ID: team, APPLE_API_KEY: '/key.p8', APPLE_API_KEY_ID: 'KEY', APPLE_API_ISSUER: 'issuer' }).args,
    ['--key', '/key.p8', '--key-id', 'KEY', '--issuer', 'issuer']);
  assert.throws(() => appleCredentials({ APPLE_TEAM_ID: team, APPLE_KEYCHAIN_PROFILE: 'release', APPLE_ID: 'dev', APPLE_APP_SPECIFIC_PASSWORD: 'secret' }), /one/i);
});

test('ad hoc, wrong team, development certificates and missing hardened runtime fail acceptance', () => {
  const details = `Authority=Developer ID Application: Test (${team})\nTeamIdentifier=${team}\nCodeDirectory flags=0x10000(runtime)`;
  assertAppIdentity(details, team);
  for (const invalid of ['Signature=adhoc', details.replace(team, 'OTHER12345'), details.replace('Developer ID Application', 'Mac Developer'), details.replace('(runtime)', '')]) {
    assert.throws(() => assertAppIdentity(invalid, team), /identity|runtime|team/i);
  }
  assertArchitecture('x86_64', 'x64');
  assertArchitecture('arm64', 'arm64');
  assert.throws(() => assertArchitecture('x86_64 arm64', 'arm64'), /architecture/i);
  assert.throws(() => assertArchitecture('x86_64', 'arm64'), /architecture/i);
});

test('notarization retries the known submission instead of uploading again, then staples', async () => {
  const calls = [];
  let waits = 0;
  const run = async (command, args) => {
    calls.push([command, ...args]);
    if (args.includes('submit')) return { stdout: '{"id":"submission-1","status":"In Progress"}' };
    if (args.includes('wait')) {
      if (++waits === 1) throw new Error('HTTP 503 Service Unavailable');
      return { stdout: '{"id":"submission-1","status":"Accepted"}' };
    }
    return { stdout: '' };
  };
  await notarizeDmg({ run, file: '/tmp/app.dmg', credentials: { args: ['--keychain-profile', 'release'] }, pause: async () => {} });
  assert.equal(calls.filter(call => call.includes('submit')).length, 1);
  assert.equal(calls.filter(call => call.includes('wait')).length, 2);
  assert(calls.filter(call => call.includes('wait')).every(call => call.includes('submission-1')));
  assert(calls.some(call => call.includes('staple')));
});

test('rejected or unauthorized notarization never staples or retries', async () => {
  for (const reason of ['Invalid', 'HTTP 401 Unauthorized']) {
    const calls = [];
    const run = async (command, args) => {
      calls.push(args);
      if (reason.startsWith('HTTP')) throw new Error(reason);
      return { stdout: JSON.stringify({ id: 'bad', status: reason }) };
    };
    await assert.rejects(notarizeDmg({ run, file: '/tmp/app.dmg', credentials: { args: [] }, pause: async () => {} }), /Invalid|401/);
    assert.equal(calls.length, 1);
  }
});

test('native verification follows the selected Sharp closure in dual-architecture staging', async t => {
  const modules = await mkdtemp(join(tmpdir(), 'quotern native architectures '));
  t.after(() => rm(modules, { recursive: true, force: true }));
  for (const arch of ['x64', 'arm64']) {
    for (const [name, file] of [[`sharp-darwin-${arch}`, 'sharp.node'], [`sharp-libvips-darwin-${arch}`, 'libvips.dylib']]) {
      const lib = join(modules, '@img', name, 'lib');
      await mkdir(lib, { recursive: true });
      await writeFile(join(lib, file), arch === 'x64' ? 'x86_64' : 'arm64');
    }
  }
  const inspect = async file => (await import('node:fs/promises')).readFile(file, 'utf8');
  await verifyNativeArchitecture({ modules, architecture: 'x64', inspect });
  await verifyNativeArchitecture({ modules, architecture: 'arm64', inspect });
  await writeFile(join(modules, '@img/sharp-darwin-arm64/lib/sharp.node'), 'x86_64');
  await assert.rejects(verifyNativeArchitecture({ modules, architecture: 'arm64', inspect }), /architecture/);
});

test('signs staged libvips and the Sharp addon for exactly the selected Mac architecture before bundling', async t => {
  const modules = await mkdtemp(join(tmpdir(), 'quotern decoder signatures '));
  t.after(() => rm(modules, { recursive: true, force: true }));
  for (const architecture of ['arm64', 'x64']) {
    const library = join(modules, '@img', 'sharp-libvips-darwin-' + architecture, 'lib', 'libvips.dylib');
    const addon = join(modules, '@img', 'sharp-darwin-' + architecture, 'lib', 'sharp.node');
    for (const file of [library, addon]) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, 'fixture');
    }
    await writeFile(join(dirname(library), 'versions.json'), '{}');
    const calls = [];
    const command = async (exe, args) => calls.push([exe, ...args]);
    const identity = 'Developer ID Application: Test (' + team + ')';
    for (const mode of ['adhoc', 'signed']) {
      calls.length = 0;
      await signNativeDecoder({ modules, architecture, mode, identity, keychain: 'build.keychain', command });
      assert.deepEqual(calls.map(call => call.at(-1)), [library, addon]);
      for (const call of calls) {
        assert.equal(call[0], 'codesign');
        assert.equal(call[call.indexOf('--sign') + 1], mode === 'signed' ? identity : '-');
        assert.equal(call.includes('--timestamp'), mode === 'signed');
        assert.equal(call.includes('--options'), false);
        assert.equal(call.includes('build.keychain'), mode === 'signed');
      }
    }
    await assert.rejects(signNativeDecoder({ modules, architecture, mode: 'signed', command }), /identity/i);
    await assert.rejects(signNativeDecoder({ modules, architecture, mode: 'adhoc', command: async () => { throw Error('signature failed'); } }), /signature failed/);
  }
});
