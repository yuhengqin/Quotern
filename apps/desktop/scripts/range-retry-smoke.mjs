import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = await mkdtemp(join(tmpdir(), 'quotern-range-retry-'));
const dataDir = join(root, 'data');
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, QUOTERN_DATA_DIR: dataDir, QUOTERN_CONFIG_HOME: join(root, 'config'),
  QUOTERN_DEV_ISOLATED: '1', CLAUDE_CONFIG_DIR: join(root, '.claude'), CODEX_HOME: join(root, '.codex'),
});
const ago = days => new Date(Date.now() - days * 86_400_000).toISOString();
let server, browser, page;
const replies = [];
let calls = 0;
try {
  const { BucketStore, createHttpServer, createLocalApiApp, listenServer, loadConfig, saveConfig, syncAll } =
    await import('../../../packages/core/dist/index.js');
  const { config } = await loadConfig(dataDir);
  config.statsSince = config.localCollectSince = ago(7);
  await saveConfig(dataDir, config);
  const project = join(root, '.claude', 'projects', '-tmp-demo');
  await mkdir(project, { recursive: true });
  await writeFile(join(project, 'session.jsonl'), JSON.stringify({
    type: 'assistant', uuid: 'uuid-1', requestId: 'req-1', timestamp: ago(14), cwd: '/tmp/demo',
    message: { id: 'msg-1', model: 'claude-sonnet-4-5', usage: { input_tokens: 60, output_tokens: 0 } },
  }) + '\n');
  const bucketStore = new BucketStore();
  const honoApp = createLocalApiApp({
    dataDir, getConfig: () => config, bucketStore, getHookStatus: async () => ({ claude: false, codex: false }),
    runSyncViaRunner: async () => {
      if (++calls === 1) return [{ source: 'claude', filesProcessed: 0, eventsParsed: 0, bucketsWritten: 0, writtenBuckets: [], error: 'fault' }];
      const results = await syncAll(dataDir, config, 'claude');
      bucketStore.apply(results.flatMap(result => result.writtenBuckets));
      return results;
    },
  });
  const staticDir = fileURLToPath(new URL('../../../packages/dashboard/dist', import.meta.url));
  server = createHttpServer({ honoApp, staticDir, host: '127.0.0.1', port: 0 });
  const { port } = await listenServer(server, '127.0.0.1', 0);
  const origin = 'http://127.0.0.1:' + port;
  browser = await chromium.launch({ headless: true, executablePath: process.env.QUOTERN_TEST_BROWSER_EXECUTABLE });
  page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(7000);
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(origin);
  const checkRange = async button => {
    const request = page.waitForResponse(res => res.url().endsWith('/functions/tud-ensure-local-range') && res.request().postDataJSON()?.days === 30);
    await button.click();
    const { data } = await (await request).json();
    replies.push([data.expanded, data.sync?.ok]);
  };
  await checkRange(page.getByText('30D', { exact: true }).first());
  await checkRange(page.getByRole('button', { name: '重试', exact: true }).first());
  assert.deepEqual(replies, [[true, false], [true, true]]);
  assert.equal(calls, 2);
  await page.getByText('60', { exact: true }).first().waitFor();
  console.log('Dashboard 7D → 30D → retry restored 60 tokens after a single injected failure.');

  const { withDataTransaction } = await import('../../../packages/core/dist/data-transaction.js');
  const shelf = page.getByRole('heading', { name: '我的成就展示架' });
  const pending = page.getByRole('status').filter({ hasText: '完成后成就会自动刷新' });
  await page.getByRole('link', { name: /^成就/ }).first().click();
  await shelf.waitFor();
  await withDataTransaction(dataDir, async () => {
    await page.getByRole('button', { name: '刷新成就' }).click();
    await pending.waitFor();
    assert.ok(await shelf.isVisible(), 'refresh keeps the last complete snapshot');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await pending.waitFor();
    assert.equal(await shelf.count(), 0, 'cold start must not show a partial collection');
    assert.equal(await page.getByText('成就收藏暂时不可用').count(), 0);
  });
  await shelf.waitFor({ timeout: 10000 });
  await pending.waitFor({ state: 'hidden' });
  console.log('Achievements recovered automatically after the collector released its transaction.');
} catch (error) {
  console.error({ calls, replies, page: (await page?.locator('body').innerText())?.slice(0, 600) });
  throw error;
} finally {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
  await rm(root, { recursive: true, force: true });
}
