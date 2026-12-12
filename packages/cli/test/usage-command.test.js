import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
const run = promisify(execFile);
const bin = fileURLToPath(new URL(
  process.env.QUOTERN_CLI_TEST_DIST
    ? `${process.env.QUOTERN_CLI_TEST_DIST}/index.js`
    : '../bin/quotern.js',
  import.meta.url,
));

test('usage queries persisted data while Desktop owns runtime without writing or starting a service', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-command-'));
  try {
    await mkdir(join(dir, 'queue'));
    const bucket = { source: 'codex', model: 'test-model', project: 'Project', hour_start: '2026-06-09T10:00:00Z', input_tokens: 100, output_tokens: 20, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 120, conversation_count: 1, token_quality: 'recorded' };
    const contents = {
      'config.json': JSON.stringify({ statsSince: '2026-01-01T00:00:00Z', lastSyncAt: '2026-06-09T10:00:00Z', token: 'private-test-secret' }),
      'tud.pid': JSON.stringify({ pid: process.pid, kind: 'desktop' }),
      'queue/2026-06.jsonl': [JSON.stringify({ ...bucket, input_tokens: 1 }), JSON.stringify(bucket), '{partial:'].join('\n'),
    };
    for (const [file, value] of Object.entries(contents)) await writeFile(join(dir, file), value);
    const before = (await readdir(dir, { recursive: true })).sort();
    const args = ['usage', 'models', '--from', '2026-06-09', '--to', '2026-06-09', '--source', 'codex', '--data-dir', dir];
    const json = await run(process.execPath, [bin, ...args, '--json'], { timeout: 15_000 });
    const report = JSON.parse(json.stdout);
    assert.equal(report.summary.tokens, 120);
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.coverage.snapshot, 'persisted');
    assert.equal(report.summary.costExplanation.tokenQualityTokens.recorded, 120);
    assert.equal(json.stdout.includes('private-test-secret'), false);
    const compact = await run(process.execPath, [bin, ...args, '--format', 'json', '--compact'], { timeout: 15_000 });
    const concise = JSON.parse(compact.stdout);
    assert.equal(compact.stderr, '');
    assert.equal(concise.view, 'compact');
    assert.equal(concise.summary.tokens, 120);
    assert.equal(concise.rows[0].source, 'codex');
    assert.equal(concise.coverage.display.lastSyncAt, '2026-06-09 18:00:00 (Asia/Shanghai)');
    assert.equal(compact.stdout.includes('private-test-secret'), false);
    const overviewArgs = [...args];
    overviewArgs[1] = 'overview';
    const overviewResult = await run(process.execPath, [bin, ...overviewArgs, '--json', '--compact'], { timeout: 15_000 });
    const overview = JSON.parse(overviewResult.stdout);
    assert.equal(overview.period, 'overview');
    assert.equal(overview.summary.tokens, 120);
    assert.equal(overview.breakdowns.daily[0].tokens, 120);
    assert.equal(overview.breakdowns.models[0].source, 'codex');
    assert.equal(overview.breakdowns.projects[0].project, 'Project');
    assert.equal(overview.coverage.snapshot, 'persisted');
    assert.equal(overviewResult.stderr, '');
    const csv = await run(process.execPath, [bin, ...args, '--csv'], { timeout: 15_000 });
    assert.ok(csv.stdout.startsWith('period,label,source,model,'));
    await assert.rejects(run(process.execPath, [bin, 'usage', '--days', '0', '--json', '--data-dir', dir]), (error) => error.code === 1 && error.stdout === '' && /days/.test(error.stderr));
    await assert.rejects(run(process.execPath, [bin, 'usage', '--data-dir', join(dir, 'missing'), '--lang', 'zh-CN']), (error) => error.code === 1 && /配置/.test(error.stderr));
    assert.deepEqual((await readdir(dir, { recursive: true })).sort(), before);
    for (const [file, value] of Object.entries(contents)) assert.equal(await readFile(join(dir, file), 'utf8'), value);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('usage projects a complete pending batch without repairing or locking user files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-read-only-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'queue'));
  const hour_start = new Date(Date.now() - 86400_000).toISOString();
  const row = { source: 'codex', model: 'test', project: 'p', hour_start, input_tokens: 100, output_tokens: 0,
    cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 100, conversation_count: 1 };
  const files = {
    'config.json': JSON.stringify({ statsSince: '2020-01-01T00:00:00Z' }),
    'cursors.json': '{}', '.next-cursors.json': '{"codex":{"files":{}}}',
    '.pending-usage.json': JSON.stringify({ version: 1, rows: [row] }),
    ['queue/' + hour_start.slice(0, 7) + '.jsonl']: '',
  };
  for (const [name, contents] of Object.entries(files)) await writeFile(join(dir, name), contents);
  const names = (await readdir(dir, { recursive: true })).sort();
  for (let i = 0; i < 2; i++) {
    const { stdout } = await run(process.execPath, [bin, 'usage', '--data-dir', dir, '--days', '7', '--json']);
    assert.equal(JSON.parse(stdout).summary.tokens, 100);
    assert.deepEqual((await readdir(dir, { recursive: true })).sort(), names);
    for (const [name, contents] of Object.entries(files)) assert.equal(await readFile(join(dir, name), 'utf8'), contents);
  }
});

test('real CLI restart replaces a provisional Codex ledger charge with matched response detail', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = await mkdtemp(join(tmpdir(), 'quotern-cli-ledger-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, '.codex'), dir = join(root, 'data'), file = join(home, 'sessions/rollout.jsonl');
  await mkdir(join(home, 'sessions'), { recursive: true });
  const env = { ...process.env, HOME: root, USERPROFILE: root, CODEX_HOME: home, QUOTERN_DEV_ISOLATED: '1',
    QUOTERN_DATA_DIR: dir, QUOTERN_CONFIG_HOME: join(root, 'config'), XDG_CONFIG_HOME: join(root, 'xdg') };
  delete env.AI_USAGE_CODEX_HOME;
  const timestamp = new Date(Date.now() - 86400_000).toISOString();
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT, rollout_path TEXT, tokens_used INTEGER, recency_at_ms INTEGER)');
  db.prepare('INSERT INTO threads VALUES(?,?,?,?)').run('c', file, 100, Date.parse(timestamp));
  db.close();
  const usage = n => ({ input_tokens: n, total_tokens: n });
  const event = (n, total) => ({ timestamp, type: 'event_msg', payload: { type: 'token_count',
    info: { model: 'gpt-5', last_token_usage: usage(n), total_token_usage: usage(total) } } });
  const lines = [{ type: 'session_meta', payload: { id: 'c' } }, event(60, 60)];
  for (let i = 0; i < 3; i++) {
    if (i === 1) lines.push({ timestamp, type: 'token_usage_record', payload: { response_id: 'r', usage: usage(40) } }, event(40, 100));
    if (i < 2) await writeFile(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
    await run(process.execPath, [bin, 'sync', '--source', 'codex'], { env, timeout: 20000 });
    const { stdout } = await run(process.execPath, [bin, 'usage', '--data-dir', dir, '--days', '7', '--json'], { env });
    assert.equal(JSON.parse(stdout).summary.tokens, 100);
  }
});
