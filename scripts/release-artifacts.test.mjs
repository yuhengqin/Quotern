import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync, gunzipSync } from 'node:zlib';
import yaml from 'js-yaml';
import { refreshMetadata, releaseLayout, verifyPlatform, verifyRecordedPlatform, verifyWindowsPayload, assembleRelease, assertReleaseRequest, requireReleaseNotes } from './release-artifacts.mjs';
import { publicKey, signature, writeMacUpdater } from './release-test-vector.mjs';

const version = '2.0.0';
const commit = 'a'.repeat(40);
const winFiles = ['Quotern-2.0.0-win-x64-setup.exe', 'Quotern-2.0.0-win-arm64-setup.exe', 'Quotern-2.0.0-win-x64-portable.exe', 'Quotern-2.0.0-win-arm64-portable.exe'];
const macFiles = ['Quotern-2.0.0-mac-x64.zip', 'Quotern-2.0.0-mac-arm64.zip', 'Quotern-2.0.0-mac-x64.dmg', 'Quotern-2.0.0-mac-arm64.dmg'];

async function fixture(t, platform) {
  const dir = await mkdtemp(join(tmpdir(), 'quotern release fixtures '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of platform === 'win' ? winFiles : macFiles) await writeFile(join(dir, name), `fixture payload ${name}`);
  return dir;
}

async function macProof(dir, mode = 'signed') {
  await writeFile(join(dir, 'macos-verification.json'), JSON.stringify({
    schemaVersion: 3, platform: 'darwin', version, commit, mode, updatePolicy: mode === 'signed' ? 'automatic' : 'manual', notarized: mode === 'signed', teamId: mode === 'signed' ? 'TEAM123456' : null, passed: true,
    nativeSession: { architecture: 'arm64', systemVersion: '26.1', archive: macFiles[1], sha256: createHash('sha256').update(await readFile(join(dir, macFiles[1]))).digest('hex'), sessionId: 'seed-codex-1', homeTokens: 60, reopenedTokens: 60, detailTokens: 60, cleanExit: true,
      hostPid: 120, sidecarPid: 121, processGroup: [120, 121] },
    checks: ['codesign', 'architecture', 'version', 'update-policy', 'zip-extracted', 'dmg-mounted', 'native-session', ...(mode === 'signed' ? ['spctl', 'stapler'] : ['adhoc-signature'])],
    files: await Promise.all(macFiles.map(async name => ({ name, sha512: createHash('sha512').update(await readFile(join(dir, name))).digest('base64') }))),
  }));
}

test('writes one update channel containing both installers and excludes portable executables', async t => {
  const dir = await fixture(t, 'win');
  await refreshMetadata({ dir, platform: 'win', version });
  const info = yaml.load(await readFile(join(dir, 'latest.yml'), 'utf8'));
  assert.deepEqual(info.files.map(f => f.url), winFiles.slice(0, 2));
  assert.equal(info.path, winFiles[0]);
  const result = await verifyPlatform({ dir, platform: 'win', version, commit, writeManifest: true });
  assert.equal(result.files.length, 7);
  assert.equal(result.commit, commit);
  assert.equal((await readFile(join(dir, 'win-artifacts.json'), 'utf8')).includes('portable.exe'), true);
});

test('Windows upgrades compare all installed files with the NSIS payload, including the bundle marker', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-nsis-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'node'));
  const files = [
    ['Quotern.exe', '__TAURI_BUNDLE_TYPE_VAR_NSS'],
    ['quotern-node.exe', 'node'],
    ['node/quotern-desktop-runtime.cjs', 'runtime'],
  ];
  const extract = (command, args) => {
    assert.equal(command, '7z.exe');
    assert.equal(args[4], 'setup.exe');
    const output = args[3].slice(2);
    for (const [file, contents] of files) {
      const name = file.split('/').at(-1);
      assert.ok(args.includes('-ir!' + name));
      writeFileSync(join(output, name), contents);
    }
  };
  for (const [file, contents] of files) await writeFile(join(dir, file), contents);
  await verifyWindowsPayload('setup.exe', dir, join(dir, 'valid'), extract);
  for (const [index, [file, contents]] of files.entries()) {
    await writeFile(join(dir, file), index === 0 ? '__TAURI_BUNDLE_TYPE_VAR_UNK' : contents + '!');
    await assert.rejects(verifyWindowsPayload('setup.exe', dir, join(dir, 'changed-' + index), extract),
      error => error.message.includes(file + ' SHA-256 mismatch'));
    await writeFile(join(dir, file), contents);
  }
});

test('publication rejects Windows installers that cannot receive signed updates', async t => {
  const dir = await fixture(t, 'win');
  await refreshMetadata({ dir, platform: 'win', version });
  await assert.rejects(
    verifyPlatform({ dir, platform: 'win', version, commit, requireSignedWindows: true }),
    /Signed Windows update artifacts are required/,
  );
});

test('Windows publication verifies the signed version and final installer bytes for both architectures', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern signed release '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const version = '2.0.0';
  const { downloads, updates } = releaseLayout(version, 'win');
  for (const file of downloads) await writeFile(join(dir, file), 'test');
  for (const file of updates) await writeFile(join(dir, file + '.sig'), signature);
  const options = { dir, platform: 'win', version, commit, requireSignedWindows: true, windowsPublicKey: publicKey };
  await refreshMetadata(options);
  assert.equal((await verifyPlatform(options)).files.length, 11);
  await assert.rejects(verifyPlatform({ ...options, windowsPublicKey: '' }), /Missing Windows updater public key/);
  await writeFile(join(dir, updates[1]), 'modified');
  await refreshMetadata(options);
  await assert.rejects(verifyPlatform(options), /Invalid Tauri update signature/);
});

test('ad-hoc releases retain both DMG/ZIP pairs but never offer an automatic update feed', async t => {
  const dir = await fixture(t, 'mac');
  await macProof(dir, 'adhoc');
  const options = { dir, platform: 'mac', version, commit, macosMode: 'adhoc', macosPublicKey: publicKey };
  const manifest = await verifyPlatform({ ...options, writeManifest: true });
  assert.equal(manifest.macosMode, 'adhoc');
  assert.equal(manifest.updatePolicy, 'manual');
  assert.deepEqual(manifest.files.map(file => file.name), [...macFiles, 'macos-verification.json']);
  await writeFile(join(dir, 'latest-mac.yml'), 'stale signed feed');
  await assert.rejects(verifyPlatform(options), /automatic|manual|feed/i);
  await refreshMetadata(options);
  await verifyPlatform(options);
  await assert.rejects(verifyPlatform({ ...options, macosMode: 'signed' }), /ENOENT|mode/i);
  await writeFile(join(dir, macFiles[1]), 'changed ZIP after verification');
  await assert.rejects(verifyPlatform(options), /proof|verified/i);
});

test('rejects missing architecture, unexpected installers and stale update hashes', async t => {
  const dir = await fixture(t, 'win');
  await refreshMetadata({ dir, platform: 'win', version });
  await rm(join(dir, winFiles[1]));
  await assert.rejects(verifyPlatform({ dir, platform: 'win', version, commit }), /missing|ENOENT/i);
  await writeFile(join(dir, winFiles[1]), 'restored');
  await refreshMetadata({ dir, platform: 'win', version });
  await writeFile(join(dir, 'Quotern-0.1.12-win-x64-setup.exe'), 'obsolete');
  await assert.rejects(verifyPlatform({ dir, platform: 'win', version, commit }), /unexpected/i);
  await rm(join(dir, 'Quotern-0.1.12-win-x64-setup.exe'));
  await writeFile(join(dir, winFiles[0]), 'changed after signing');
  await assert.rejects(verifyPlatform({ dir, platform: 'win', version, commit }), /hash|size/i);
});

test('detects stale blockmaps even when the update hash is refreshed independently', async t => {
  const dir = await fixture(t, 'win');
  await refreshMetadata({ dir, platform: 'win', version });
  const stale = await readFile(join(dir, `${winFiles[0]}.blockmap`));
  await writeFile(join(dir, winFiles[0]), 'final stapled bytes');
  await refreshMetadata({ dir, platform: 'win', version });
  await writeFile(join(dir, `${winFiles[0]}.blockmap`), stale);
  await assert.rejects(verifyPlatform({ dir, platform: 'win', version, commit }), /blockmap/i);
});

test('accepts equivalent blockmaps with different gzip headers and compression', async t => {
  const dir = await fixture(t, 'win');
  await refreshMetadata({ dir, platform: 'win', version });
  for (const name of winFiles.slice(0, 2)) {
    const file = join(dir, `${name}.blockmap`);
    const original = await readFile(file);
    const encoded = gzipSync(gunzipSync(original), { level: 0 });
    // zlib's gzip OS byte can differ on the Windows producer and Linux verifier.
    encoded[9] = original[9] === 3 ? 10 : 3;
    assert.notDeepEqual(encoded, original);
    assert.deepEqual(gunzipSync(encoded), gunzipSync(original));
    await writeFile(file, encoded);
  }
  await verifyPlatform({ dir, platform: 'win', version, commit });
});

for (const invalid of [Buffer.from('not gzip'), gzipSync(Buffer.from('{invalid JSON'))]) {
  test('rejects a blockmap that cannot be decompressed and parsed', async t => {
    const dir = await fixture(t, 'win');
    await refreshMetadata({ dir, platform: 'win', version });
    await writeFile(join(dir, `${winFiles[0]}.blockmap`), invalid);
    await assert.rejects(verifyPlatform({ dir, platform: 'win', version, commit }), /blockmap/i);
  });
}

test('macOS metadata describes final bytes and requires matching Apple verification evidence', async t => {
  const dir = await fixture(t, 'mac');
  await writeMacUpdater(dir, version);
  await refreshMetadata({ dir, platform: 'mac', version, macosPublicKey: publicKey });
  await assert.rejects(verifyPlatform({ dir, platform: 'mac', version, commit, macosPublicKey: publicKey }), /macos-verification|Apple/i);
  await macProof(dir);
  const manifest = await verifyPlatform({ dir, platform: 'mac', version, commit, writeManifest: true, macosPublicKey: publicKey });
  assert.equal(manifest.files.length, 16);
  await writeFile(join(dir, macFiles[2]), 'DMG stapled after verification');
  await refreshMetadata({ dir, platform: 'mac', version, macosPublicKey: publicKey });
  await assert.rejects(verifyPlatform({ dir, platform: 'mac', version, commit, macosPublicKey: publicKey }), /evidence|proof|verified/i);
});

test('refuses path traversal in update metadata and uses the prerelease channel', async t => {
  const dir = await fixture(t, 'win');
  await refreshMetadata({ dir, platform: 'win', version });
  const info = yaml.load(await readFile(join(dir, 'latest.yml'), 'utf8'));
  info.files[0].url = '../other.exe';
  await writeFile(join(dir, 'latest.yml'), yaml.dump(info));
  await assert.rejects(verifyPlatform({ dir, platform: 'win', version, commit }), /metadata|URL|unexpected/i);
  const beta = await fixture(t, 'win');
  for (const name of winFiles) {
    await copyFile(join(beta, name), join(beta, name.replace('2.0.0', '0.1.14-beta.1')));
    await rm(join(beta, name));
  }
  await refreshMetadata({ dir: beta, platform: 'win', version: '0.1.14-beta.1' });
  assert.equal(yaml.load(await readFile(join(beta, 'beta.yml'), 'utf8')).version, '0.1.14-beta.1');
  // PrivateGitHubProvider 6.8.9 always requests the default channel, even for prereleases.
  assert.deepEqual(await readFile(join(beta, 'latest.yml')), await readFile(join(beta, 'beta.yml')));
  await verifyPlatform({ dir: beta, platform: 'win', version: '0.1.14-beta.1', commit });
  await writeFile(join(beta, 'latest.yml'), 'stale private feed');
  await assert.rejects(verifyPlatform({ dir: beta, platform: 'win', version: '0.1.14-beta.1', commit }), /alias|channel/i);
});

for (const macosMode of ['signed', 'adhoc']) test(`${macosMode} assembly requires both platforms and source at the same commit`, async t => {
  const input = await mkdtemp(join(tmpdir(), 'quotern release assembly '));
  t.after(() => rm(input, { recursive: true, force: true }));
  const win = await fixture(t, 'win');
  const mac = await fixture(t, 'mac');
  await refreshMetadata({ dir: win, platform: 'win', version });
  if (macosMode === 'signed') await writeMacUpdater(mac, version);
  await refreshMetadata({ dir: mac, platform: 'mac', version, macosMode, macosPublicKey: publicKey });
  await macProof(mac, macosMode);
  const w = await verifyPlatform({ dir: win, platform: 'win', version, commit, writeManifest: true });
  const m = await verifyPlatform({ dir: mac, platform: 'mac', version, commit, macosMode, writeManifest: true, macosPublicKey: publicKey });
  for (const [source, manifest] of [[win, w], [mac, m]]) {
    const target = join(input, manifest.platform);
    await mkdir(target);
    for (const file of manifest.files) await copyFile(join(source, file.name), join(target, file.name));
    await copyFile(join(source, `${manifest.platform}-artifacts.json`), join(target, `${manifest.platform}-artifacts.json`));
  }
  const output = join(input, 'assembled');
  await assert.rejects(assembleRelease({ input, output, version, commit, macosMode, macosPublicKey: publicKey }), /source/i);
  await writeFile(join(input, 'source-archive.json'), JSON.stringify({ status: 'passed', mode: 'ref', version, commit: 'b'.repeat(40), archiveSha256: 'c'.repeat(64) }));
  await assert.rejects(assembleRelease({ input, output, version, commit, macosMode, macosPublicKey: publicKey }), /commit/i);
  await writeFile(join(input, 'source-archive.json'), JSON.stringify({ status: 'passed', mode: 'ref', version, commit, archiveSha256: 'c'.repeat(64) }));
  await assert.rejects(assembleRelease({ input, output, version, commit, macosMode: macosMode === 'signed' ? 'adhoc' : 'signed', macosPublicKey: publicKey }), /mode/i);
  const result = await assembleRelease({ input, output, version, commit, macosMode, macosPublicKey: publicKey });
  assert.equal(result.assets.filter(name => /\.(exe|dmg|zip)$/.test(name)).length, 8);
  assert.equal(result.assets.filter(name => /(?:\.app\.tar\.gz(?:\.sig)?|tauri-darwin-[\w]+\.json)$/.test(name)).length, macosMode === 'signed' ? 6 : 0);
  assert.ok(result.assets.includes('checksums-sha256.txt'));
  const blockmapFile = join(input, 'win', `${winFiles[0]}.blockmap`);
  const originalBlockmap = await readFile(blockmapFile);
  await writeFile(blockmapFile, gzipSync(gunzipSync(originalBlockmap), { level: 0 }));
  // Semantic verification must not weaken the manifest's exact final-byte hash binding.
  await assert.rejects(assembleRelease({ input, output: join(input, 'changed-map'), version, commit, macosMode, macosPublicKey: publicKey }), /manifest.*hash/i);
  await writeFile(blockmapFile, originalBlockmap);
  await writeFile(join(input, 'win', winFiles[0]), 'changed after platform verification');
  await assert.rejects(assembleRelease({ input, output: join(input, 'another'), version, commit, macosMode, macosPublicKey: publicKey }), /hash|size/i);
});

test('publishing is explicit, requires a matching version tag, and rejects a dirty checkout', () => {
  assert.doesNotThrow(() => assertReleaseRequest({ version, commit, ref: 'refs/heads/main', publish: false, dirty: true }));
  assert.throws(() => assertReleaseRequest({ version, commit, ref: 'refs/heads/main', publish: true, dirty: false }), /tag/i);
  assert.throws(() => assertReleaseRequest({ version, commit, ref: 'refs/tags/v0.1.12', publish: true, dirty: false }), /version|tag/i);
  assert.throws(() => assertReleaseRequest({ version, commit, ref: 'refs/tags/v2.0.0', publish: true, dirty: true }), /clean|dirty/i);
  assert.doesNotThrow(() => assertReleaseRequest({ version, commit, ref: 'refs/tags/v2.0.0', publish: true, dirty: false }));
});

test('draft publication requires nonempty release notes for the exact version', async t => {
  const root = await mkdtemp(join(tmpdir(), 'quotern release notes '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'docs', 'release-notes');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'v0.1.12.md'), '# Quotern v0.1.12\n\nPrevious release.\n');
  await assert.rejects(requireReleaseNotes({ root, version }), /Missing.*v2\.0\.0\.md/i);
  const file = join(directory, `v${version}.md`);
  await writeFile(file, '\n  \n');
  await assert.rejects(requireReleaseNotes({ root, version }), /empty/i);
  await writeFile(file, `# Quotern v${version}\n\n- 修复便携版更新行为。\n`);
  assert.equal(await requireReleaseNotes({ root, version }), file);
  await assert.rejects(requireReleaseNotes({ root, version: '../outside' }), /version/i);
});

test('signed macOS updater requires both archives, matching signatures, version and feeds', async t => {
  const dir = await fixture(t, 'mac');
  const options = { dir, platform: 'mac', version, commit, macosPublicKey: publicKey };
  await macProof(dir);
  await assert.rejects(refreshMetadata(options), /Signed macOS update artifacts/);
  await writeMacUpdater(dir, version);
  await refreshMetadata(options);
  await assert.rejects(verifyPlatform({ ...options, macosPublicKey: '' }), /Missing macOS/);
  await assert.rejects(verifyPlatform({ ...options, macosPublicKey: 'invalid' }), /public key/);
  const file = join(dir, 'Quotern-' + version + '-mac-arm64.app.tar.gz');
  await writeFile(file, 'changed');
  await assert.rejects(verifyPlatform(options), /Invalid Tauri/);
  await writeMacUpdater(dir, version);
  await writeFile(join(dir, 'tauri-darwin-x86_64.json'), '{}');
  await assert.rejects(verifyPlatform(options), /feed/);
  await refreshMetadata(options);
  await rm(file + '.sig');
  await assert.rejects(verifyPlatform(options), /ENOENT|missing/);
  const other = '2.0.1';
  await writeMacUpdater(dir, other);
  for (const name of releaseLayout(other, 'mac').downloads) await writeFile(join(dir, name), 'test');
  await assert.rejects(refreshMetadata({ ...options, version: other }), /signature or version/);
});

test('verification never creates or rebinds provenance to another commit', async t => {
  const dir = await fixture(t, 'win');
  const options = { dir, platform: 'win', version, commit };
  await refreshMetadata(options);
  await assert.rejects(verifyRecordedPlatform(options), /ENOENT|missing/);
  await verifyPlatform({ ...options, writeManifest: true });
  const evidence = join(dir, 'win-artifacts.json');
  const before = await readFile(evidence);
  await verifyRecordedPlatform(options);
  await assert.rejects(verifyRecordedPlatform({ ...options, commit: 'b'.repeat(40) }), /commit mismatch/);
  const map = join(dir, winFiles[0] + '.blockmap');
  await writeFile(map, gzipSync(gunzipSync(await readFile(map)), { level: 0 }));
  await assert.rejects(verifyRecordedPlatform(options), /manifest.*hash/i);
  assert.deepEqual(await readFile(evidence), before);
});
