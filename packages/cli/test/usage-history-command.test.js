import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
const run = promisify(execFile);
const bin = fileURLToPath(new URL(process.env.QUOTERN_CLI_TEST_DIST ? process.env.QUOTERN_CLI_TEST_DIST + '/index.js' : '../bin/quotern.js', import.meta.url));
const cli = (...args) => run(process.execPath, [bin, 'usage', ...args], { timeout: 20000 });

test('audit, trace, diff and rebuild run before runtime setup and preserve the original history', async t => {
  const root = await mkdtemp(join(tmpdir(), 'quotern-history-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const before = join(root, 'before'), dir = join(root, 'input'), target = join(root, 'copy');
  const row = { source: 'codex', project: 'demo', model: 'demo', hour_start: '2026-01-01T01:00:00Z',
    input_tokens: 10, output_tokens: 5, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 2, total_tokens: 15 };
  for (const source of [before, dir]) {
    await mkdir(join(source, 'queue'), { recursive: true });
    await writeFile(join(source, 'config.json'), JSON.stringify({ statsSince: '2026-01-01T00:00:00Z', deviceId: 'private-device' }));
    await writeFile(join(source, 'queue/2026-01.jsonl'), JSON.stringify(row) + '\n' + (source === dir ? JSON.stringify({ ...row, input_tokens: 20 }) : ''));
  }
  const original = await readFile(join(dir, 'queue/2026-01.jsonl'), 'utf8');
  const args = ['--data-dir', dir, '--source', 'codex', '--from', '2026-01-01', '--to', '2026-01-01'];
  const read = async (...args) => {
    const { stdout, stderr } = await cli(...args, '--json', '--compact');
    assert.equal(stderr, '');
    assert.equal(stdout.trim().split('\n').length, 1);
    assert.doesNotMatch(stdout, /private-device/);
    return JSON.parse(stdout);
  };
  const audit = await read('audit', ...args);
  assert.equal(audit.summary.tokens, 27);
  assert.equal(audit.issues.counts.total_mismatch, 1);
  const trace = await read('trace', '--all', '--data-dir=' + dir, '--limit', '1');
  assert.equal(trace.records[0].revisions[1].deltaTokens, 10);
  const diff = await read('diff', ...args, '--against', before);
  assert.equal(diff.delta.tokens, 10);
  assert.deepEqual(diff.changes[0].reasons, ['tokens']);
  const human = await cli('trace', ...args, '--lang', 'zh-CN');
  assert.match(human.stdout, /queue\/2026-01.jsonl/);
  assert.match(human.stdout, /\+10/);
  const rebuilt = await read('rebuild', '--data-dir', dir, '--target', target);
  assert.equal(rebuilt.correctedTotals, 2);
  assert.equal((await read('audit', '--all', '--data-dir', target)).issues.count, 0);
  assert.deepEqual((await readdir(dir)).sort(), ['config.json', 'queue']);
  assert.equal(await readFile(join(dir, 'queue/2026-01.jsonl'), 'utf8'), original);
  await assert.rejects(cli('rebuild', '--data-dir', dir, '--target', target), err => err.code === 1 && /TARGET_EXISTS/.test(err.stderr));
});

test('history commands retain usage and diagnose malformed quality values', async t => {
  const root = await mkdtemp(join(tmpdir(), 'quotern-quality-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = join(root, 'before'), current = join(root, 'after');
  const row = { source: 'codex', model: 'gpt-5', hour_start: '2026-01-01T10:00:00Z',
    input_tokens: 10, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
    conversation_count: 1, total_tokens: 10 };
  for (const dir of [previous, current]) {
    await mkdir(join(dir, 'queue'), { recursive: true });
    await writeFile(join(dir, 'config.json'), JSON.stringify({ statsSince: '2026-01-01T00:00:00Z' }));
    const rows = [{ toString: 0 }, ['recorded']].map((quality, i) => ({
      ...row, project: 'project-' + i, token_quality: dir === current ? quality : 'recorded',
    }));
    await writeFile(join(dir, 'queue/2026-01.jsonl'), rows.map(item => JSON.stringify(item) + '\n').join(''));
  }
  for (const action of ['audit', 'trace', 'diff']) {
    const args = action === 'diff' ? ['--against', previous] : [];
    const { stdout, stderr } = await cli(action, '--data-dir', current, '--all', '--json', ...args);
    assert.equal(stderr, '');
    const result = JSON.parse(stdout), report = result.after ?? result;
    assert.equal(report.summary.tokens, 20);
    assert.equal(report.issues.counts.invalid_quality, 2);
    assert.equal(report.summary.costExplanation.tokenQualityTokens.unknown, 20);
    assert.equal(report.summary.costExplanation.tokenQualityTokens.recorded, 0);
    if (action === 'trace') assert.deepEqual(result.records.map(row => row.events[0].quality), [null, null]);
    if (action === 'diff') assert.deepEqual(result.changes.map(item => item.reasons), [['quality'], ['quality']]);
  }
});

test('history actions reject incompatible options and never silently ignore a filter on rebuild', async () => {
  for (const args of [['diff'], ['trace', '--csv'], ['audit', '--limit', '5'], ['trace', '--days', '1', '--all'], ['rebuild'],
    ['rebuild', '--target', 'unused', '--project', 'demo'], ['rebuild', '--target', 'unused', '--source', 'all'], ['trace', '--offset', '-1'],
    ['diff', '--against', 'a', '--against', 'b'], ['audit', 'weekly']]) {
    await assert.rejects(cli(...args, '--lang', 'en'), e => e.code === 1 && !e.stdout && !e.stderr.includes('at file:'));
  }
});

test('history help is local, accessible in each CLI locale and includes the non-overwrite rule', async () => {
  for (const [lang, pattern] of [['zh-CN', /新目录/], ['en', /new directory/i], ['ja', /新しい/], ['ko', /새 디렉터리/]]) {
    const help = (await cli('rebuild', '--lang', lang, '--help')).stdout;
    assert.match(help, /--target/);
    assert.match(help, /--against/);
    assert.match(help, pattern);
  }
});
