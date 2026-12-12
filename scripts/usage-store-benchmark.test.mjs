import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test } from 'node:test';

const run = (...args) => promisify(execFile)(process.execPath, ['scripts/usage-store-benchmark.mjs', ...args]);

test('两个存储引擎以相同的绝对值覆盖、日期范围和最新增量回读', async () => {
  const { stdout } = await run('--days', '40', '--per-day', '4', '--samples', '2');
  const result = JSON.parse(stdout);
  assert.deepEqual(result.stores.map(store => store.engine), ['jsonl', 'sqlite']);
  for (const store of result.stores) {
    assert.equal(store.rows, 160);
    assert.equal(store.weekRows, 28);
    assert.equal(store.revisions, 200);
    assert.equal(store.samples, 2);
    assert.equal(store.lastTokens, 102);
    assert.ok(store.bytes > 0);
    assert.ok(store.readMs >= 0 && store.weekP95Ms >= 0 && store.incrementP95Ms >= 0);
  }
  assert.equal(result.stores[0].digest, result.stores[1].digest);
  assert.match(result.stores[0].digest, /^[a-f0-9]{64}$/);
});

test('基准只接受正整数规模参数，不接受已有数据目录', async () => {
  await assert.rejects(run('--days', '1.5'), /--days/);
  await assert.rejects(run('--data-dir', '/'), /--data-dir/);
});

test('会话压力基准核对真实分页、排序和项目筛选后的首项与总数', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['scripts/session-list-benchmark.mjs', '--sessions', '1000', '--samples', '2']);
  const result = JSON.parse(stdout);
  assert.equal(result.recent.matches, 1000);
  assert.equal(result.project.matches, 8);
  assert.equal(result.totalTokens, 500500);
  assert.ok(result.peakRssKiB > 0 && result.recent.p95Ms >= 0);
});
