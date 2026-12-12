import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import { runDoctorDiagnostics } from '../src/doctor.js';
import { cursorsPath } from '../src/paths.js';
import { pidFilePath } from '../src/runtime-pid.js';
import { isSyncSourcePresent } from '../src/sync/source-presence.js';
import { SYNC_SOURCE_IDS } from '../src/sync/sources.js';
import type { TudConfig } from '../src/types.js';
import { appSupportDir, isolateAgentHome, seedClaudeSession } from './platform-fixtures.js';

let home: string;
let restoreHome: () => void;

test.beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'quotern-doctor-home-'));
  restoreHome = isolateAgentHome(home);
});

test.afterEach(async () => {
  restoreHome();
  await rm(home, { recursive: true, force: true });
});

function mockConfig(dir: string, overrides: Partial<TudConfig> = {}): TudConfig {
  return {
    deviceId: 'test-device-uuid',
    hostname: 'test-host',
    dataDir: dir,
    statsSince: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

async function withIsolatedConfigHome<T>(fn: () => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), 'quotern-doctor-cfg-home-'));
  const prev = process.env.QUOTERN_CONFIG_HOME;
  process.env.QUOTERN_CONFIG_HOME = home;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.QUOTERN_CONFIG_HOME;
    else process.env.QUOTERN_CONFIG_HOME = prev;
  }
}

function findItem(
  report: Awaited<ReturnType<typeof runDoctorDiagnostics>>,
  categoryId: string,
  itemId: string,
) {
  const category = report.categories.find((c) => c.id === categoryId);
  assert.ok(category, `missing category ${categoryId}`);
  const item = category.items.find((i) => i.id === itemId);
  assert.ok(item, `missing item ${itemId}`);
  return item;
}

test('runDoctorDiagnostics returns structured diagnostic report', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'quotern-doctor-test-'));
  const report = await runDoctorDiagnostics({
    dataDir: tempDir,
    config: mockConfig(tempDir),
    port: 65432,
    skipNetworkProbe: true,
  });

  assert.ok(report.timestamp);
  assert.equal(report.categories.length, 3);

  const nodeItem = findItem(report, 'runtime', 'runtime-node');
  assert.equal(nodeItem.status, 'ok');

  const dataDirItem = findItem(report, 'storage', 'storage-datadir');
  assert.equal(dataDirItem.status, 'ok');

  const collectorsCat = report.categories.find((c) => c.id === 'collectors');
  assert.ok(collectorsCat);
  assert.equal(report.collectors.total, SYNC_SOURCE_IDS.length);

  const networkCat = report.categories.find((c) => c.id === 'network');
  assert.equal(networkCat, undefined);

  assert.ok(report.summary.okCount > 0);
  assert.equal(typeof report.summary.errorCount, 'number');
  assert.equal(typeof report.summary.warnCount, 'number');
});

test('collectors use sync source ids, not catalog integration keys', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'quotern-doctor-collectors-'));
  const report = await runDoctorDiagnostics({
    dataDir: tempDir,
    config: mockConfig(tempDir),
    skipNetworkProbe: true,
  });

  const keys = report.collectors.items.map((item) => item.key);
  assert.deepEqual(keys, [...SYNC_SOURCE_IDS]);
  assert.equal(
    report.collectors.items.find((item) => item.key === 'claude-code'),
    undefined,
  );
  assert.equal(
    report.collectors.items.find((item) => item.key === 'qwen-code'),
    undefined,
  );

  const claude = report.collectors.items.find((item) => item.key === 'claude');
  assert.ok(claude);
  assert.equal(claude.displayName, 'Claude Code');
  assert.ok(claude.hookStatus === 'active' || claude.hookStatus === 'inactive');

  const qwen = report.collectors.items.find((item) => item.key === 'qwen');
  assert.ok(qwen);
  assert.equal(qwen.displayName, 'Qwen Code');
  assert.equal(qwen.hookStatus, undefined);

  const qwenwork = report.collectors.items.find((item) => item.key === 'qwenwork');
  assert.ok(qwenwork);
  assert.equal(qwenwork.displayName, 'QwenWork');

  const commandCode = report.collectors.items.find((item) => item.key === 'command-code');
  assert.ok(commandCode);
  assert.equal(commandCode.displayName, 'Command Code');
});

test('doctor distinguishes Claude polling from project logs that appear later', async () => {
  const diagnose = () => runDoctorDiagnostics({ dataDir: home, config: mockConfig(home) });
  const empty = await diagnose();
  assert.equal(empty.collectors.items.find((item) => item.key === 'claude')?.present, false);
  assert.equal(empty.collectors.detected, 0);
  assert.equal(findItem(empty, 'collectors', 'collectors-summary').status, 'warn');
  assert.equal(empty.summary.status, 'warn');
  assert.equal(isSyncSourcePresent('claude'), true);

  await mkdir(join(home, '.claude', 'projects'), { recursive: true });
  await writeFile(join(home, '.claude', 'settings.json'), '{}');
  await writeFile(join(home, '.claude', 'history.jsonl'), '{}\n');
  assert.equal((await diagnose()).collectors.detected, 0);

  const project = join(home, '.claude', 'projects', '-Users-dev-app');
  await mkdir(project);
  await writeFile(join(project, 'session.jsonl'), '');
  assert.equal((await diagnose()).collectors.detected, 0);

  await seedClaudeSession(home);
  const found = await diagnose();
  assert.equal(found.collectors.items.find((item) => item.key === 'claude')?.present, true);
  assert.equal(found.collectors.detected, 1);
  assert.equal(found.summary.status, 'ok');
});

test('doctor finds Claude logs in custom, profile and desktop project trees', async () => {
  process.env.CLAUDE_CONFIG_DIR = join(home, 'custom');
  for (const root of [
    process.env.CLAUDE_CONFIG_DIR,
    join(home, '.claude-work'),
    join(home, '.config', 'claude'),
    join(appSupportDir(home, 'Claude-3p'), 'local-agent-mode-sessions', 'sandbox', '.claude'),
    join(appSupportDir(home, 'Claude'), 'claude-code-sessions', 'sandbox', '.claude'),
  ]) {
    const project = join(root, 'projects', 'app', 'subagents');
    await mkdir(project, { recursive: true });
    const file = join(project, 'agent.jsonl');
    await writeFile(file, '{"type":"assistant"}\n');
    const report = await runDoctorDiagnostics({ dataDir: home, config: mockConfig(home) });
    assert.equal(report.collectors.items.find((item) => item.key === 'claude')?.present, true, root);
    await rm(file);
    const removed = await runDoctorDiagnostics({ dataDir: home, config: mockConfig(home) });
    assert.equal(removed.collectors.items.find((item) => item.key === 'claude')?.present, false, root);
  }
});

test('runDoctorDiagnostics clears a stale tud.pid lock', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'quotern-doctor-pid-test-'));
  const deadPid = 9999999;
  await writeFile(
    join(tempDir, 'tud.pid'),
    JSON.stringify({ pid: deadPid, kind: 'cli' }),
  );

  const report = await runDoctorDiagnostics({
    dataDir: tempDir,
    config: mockConfig(tempDir),
    skipNetworkProbe: true,
  });

  const pidItem = findItem(report, 'runtime', 'runtime-pid');
  assert.equal(pidItem.status, 'info');
  assert.match(pidItem.message, /已清理失效的锁文件/);
  assert.ok(pidItem.message.includes(String(deadPid)));
  assert.equal(existsSync(pidFilePath(tempDir)), false);
  assert.equal(
    report.summary.suggestions.some((s) => s.includes('rm') || s.includes('Remove-Item')),
    false,
  );
});

test('unreadable tud.pid is cleared and reported', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'quotern-doctor-pid-junk-'));
  await writeFile(join(tempDir, 'tud.pid'), 'not-a-pid');

  const report = await runDoctorDiagnostics({
    dataDir: tempDir,
    config: mockConfig(tempDir),
    skipNetworkProbe: true,
  });

  const pidItem = findItem(report, 'runtime', 'runtime-pid');
  assert.equal(pidItem.status, 'info');
  assert.match(pidItem.message, /已清理无法识别的 tud\.pid/);
  assert.equal(existsSync(pidFilePath(tempDir)), false);
});

test('cursors are read from cursorsPath, not queue/cursors.json', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'quotern-doctor-cursors-'));
  await mkdir(join(tempDir, 'queue'), { recursive: true });
  await writeFile(join(tempDir, 'queue', 'cursors.json'), '{"claude":{}}');

  const misplaced = await runDoctorDiagnostics({
    dataDir: tempDir,
    config: mockConfig(tempDir),
    skipNetworkProbe: true,
  });
  const misplacedItem = findItem(misplaced, 'storage', 'storage-cursors');
  assert.equal(misplacedItem.status, 'info');
  assert.match(misplacedItem.message, /尚未产生/);

  await writeFile(cursorsPath(tempDir), '{"claude":{},"codex":{}}');
  const placed = await runDoctorDiagnostics({
    dataDir: tempDir,
    config: mockConfig(tempDir),
    skipNetworkProbe: true,
  });
  const placedItem = findItem(placed, 'storage', 'storage-cursors');
  assert.equal(placedItem.status, 'ok');
  assert.match(placedItem.message, /2 个数据源/);
});

test('panel port falls back to config.serverPort', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'quotern-doctor-port-'));
  const report = await runDoctorDiagnostics({
    dataDir: tempDir,
    config: mockConfig(tempDir, { serverPort: 9000 }),
    skipNetworkProbe: true,
  });

  const portItem = findItem(report, 'runtime', 'runtime-port');
  assert.match(portItem.message, /9000/);
});

test('corrupt config.json is reported as recovered, not healthy', async () => {
  await withIsolatedConfigHome(async () => {
    const dir = await mkdtemp(join(tmpdir(), 'quotern-doctor-corrupt-'));
    await writeFile(join(dir, 'config.json'), '{not-json', 'utf8');
    const report = await runDoctorDiagnostics({
      dataDir: dir,
      skipNetworkProbe: true,
    });
    const configItem = findItem(report, 'storage', 'storage-config');
    assert.equal(configItem.status, 'warn');
    assert.match(configItem.message, /已自动恢复/);
    assert.match(configItem.detail ?? '', /config\.json\.bak/);
  });
});
