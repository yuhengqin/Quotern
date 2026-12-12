import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { accumulateBucket, bucketsFromState, type BucketAccumulator } from '../src/parsers/shared.js';
import { appendBuckets, commitUsageBatch, loadBucketsForRange, saveCursors } from '../src/queue/index.js';
import { visitJsonlFile } from '../src/queue/storage.js';
import { aggregateUsageSummary } from '../src/aggregate.js';
import { BucketStore } from '../src/server/state.js';
import type { QueueBucket } from '../src/types.js';

const stamp = '2026-12-01T00:00:00.000Z';
const row: QueueBucket = { hour_start: stamp, source: 'codex', model: 'm', project: 'p', input_tokens: 10, output_tokens: 0,
  cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 10, conversation_count: 1 };
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-integrity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'queue'));
  return { dir, path: join(dir, 'queue/2026-12.jsonl') };
}

test('模型和项目含分隔符时，解析、队列重放、内存更新和报表保持独立', async t => {
  const { dir } = await fixture(t);
  const state: BucketAccumulator = new Map();
  for (const [model, project] of [['m|x', 'p'], ['m', 'x|p'], ['m%7Cx', 'p']] as const) {
    accumulateBucket(state, 'codex', model, project, stamp, row);
  }
  const rows = bucketsFromState(state, 'codex');
  assert.equal(rows.length, 3);
  await appendBuckets(dir, rows);
  const store = new BucketStore();
  await store.reload(dir, stamp);
  store.apply([{ ...row, model: 'm|x', total_tokens: 40, input_tokens: 40 }]);
  assert.deepEqual(store.getRows().map(r => r.total_tokens).sort((a, b) => a - b), [10, 10, 40]);
  assert.equal(aggregateUsageSummary(store.getRows(), stamp).totalTokens, 60);
});

test('正常追加保留末尾无换行的完整历史，残片也不会吞掉下一行', async t => {
  const { dir, path } = await fixture(t);
  for (const tail of ['', '\n{"broken":']) {
    const existing = JSON.stringify(row) + tail;
    await writeFile(path, existing);
    await commitUsageBatch(dir, [{ ...row, project: 'new' }], {});
    assert.deepEqual((await loadBucketsForRange(dir, stamp)).map(r => r.project), ['p', 'new']);
    assert.ok((await readFile(path, 'utf8')).startsWith(existing + '\n'));
  }
});

test('跨月按 UTC 起点裁剪历史，查询不打开范围外的不可读文件', async t => {
  const { dir, path } = await fixture(t);
  await mkdir(join(dir, 'queue/2026-10.jsonl'));
  await writeFile(join(dir, 'queue/2026-11.jsonl'), JSON.stringify({ ...row, hour_start: '2026-11-30T23:30:00.000Z', project: 'prev' }));
  await writeFile(path, JSON.stringify(row));
  const rows = await loadBucketsForRange(dir, '2026-12-01T07:30:00+08:00');
  assert.deepEqual(rows.map(r => r.project), ['prev', 'p']);
});

test('访问函数自身的异常不会被误当成非法 JSON 行跳过', async t => {
  const { path } = await fixture(t);
  await writeFile(path, '{\n' + JSON.stringify(row));
  await assert.rejects(visitJsonlFile(path, () => { throw new SyntaxError('visitor failed'); }), /visitor failed/);
});

test('损坏的待提交批次不能替换正式游标和合法队列', async t => {
  const { dir, path } = await fixture(t);
  const marker = join(dir, '.pending-usage.json');
  await writeFile(path, JSON.stringify(row) + '\n');
  await writeFile(join(dir, 'cursors.json'), '{}');
  for (const bad of [{ ...row, input_tokens: -1 }, { ...row, hour_start: 'invalid' }, { ...row, source: null }]) {
    await writeFile(marker, JSON.stringify({ version: 1, rows: [row, bad] }));
    await writeFile(join(dir, '.next-cursors.json'), '{"codex":{"files":{}}}');
    await assert.rejects(loadBucketsForRange(dir, stamp), /Invalid pending usage batch/);
    await assert.rejects(saveCursors(dir, {}), /Invalid pending usage batch/);
    assert.equal(await readFile(join(dir, 'cursors.json'), 'utf8'), '{}');
    assert.equal(await readFile(path, 'utf8'), JSON.stringify(row) + '\n');
  }
});

test('拒绝无效写入时不发布待处理标记，后一批可正常提交', async t => {
  const { dir } = await fixture(t);
  await assert.rejects(appendBuckets(dir, [{ ...row, total_tokens: -1 }]), /Invalid usage/);
  await assert.rejects(commitUsageBatch(dir, [{ ...row, cache_creation_input_tokens: NaN }], {}), /Invalid usage/);
  await assert.rejects(readFile(join(dir, '.pending-usage.json')), { code: 'ENOENT' });
  await commitUsageBatch(dir, [row], {});
  assert.deepEqual(await loadBucketsForRange(dir, stamp), [row]);
});

test('暂存游标损坏时保留待恢复批次和原游标，不写入任何月份', async t => {
  const { dir, path } = await fixture(t);
  const before = '{"codex":{"files":{}}}';
  await writeFile(join(dir, 'cursors.json'), before);
  await writeFile(join(dir, '.pending-usage.json'), JSON.stringify({ version: 1, rows: [row] }));
  for (const broken of ['{', '[]', '{"codex":{"files":{"x":null}}}']) {
    await writeFile(join(dir, '.next-cursors.json'), broken);
    await assert.rejects(saveCursors(dir, {}), /Invalid pending usage cursors/);
    assert.equal(await readFile(join(dir, 'cursors.json'), 'utf8'), before);
    await assert.rejects(readFile(path), { code: 'ENOENT' });
  }
  await writeFile(join(dir, '.next-cursors.json'), '{}');
  await saveCursors(dir, {});
  assert.deepEqual(await loadBucketsForRange(dir, stamp), [row]);
});

test('进程中断后，即使被换成结构有效的其他游标，也不让批次错配', async t => {
  const { dir, path } = await fixture(t);
  await mkdir(path);
  await assert.rejects(commitUsageBatch(dir, [row], { codex: { files: {} } }));
  await rm(path, { recursive: true });
  const staged = join(dir, '.next-cursors.json');
  const bytes = await readFile(staged);
  await writeFile(staged, '{}\n');
  await assert.rejects(saveCursors(dir, {}), /Invalid pending usage cursors/);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  await writeFile(staged, bytes);
  const marker = join(dir, '.pending-usage.json');
  const original = await readFile(marker, 'utf8');
  await writeFile(marker, original.replace('"project":"p"', '"project":"q"'));
  await assert.rejects(loadBucketsForRange(dir, stamp), /Invalid pending usage batch/);
  await assert.rejects(saveCursors(dir, {}), /Invalid pending usage batch/);
  await writeFile(marker, original);
  await saveCursors(dir, {});
  assert.deepEqual(await loadBucketsForRange(dir, stamp), [row]);
});
