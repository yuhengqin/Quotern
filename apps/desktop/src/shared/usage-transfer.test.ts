import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { encodeUsageJson } from '../sidecar/protocol.js';
import { decodeUsageReply, isUsageTransfer } from './usage-transfer.js';

test('only the large read routes negotiate gzip on the private bridge', () => {
  for (const route of ['usage-dataset', 'usage-report', 'session-activity']) {
    const path = '/functions/tud-' + route;
    assert.ok(isUsageTransfer(path + '?days=7'));
    assert.ok(isUsageTransfer(path, 'get'));
    assert.equal(isUsageTransfer(path, 'POST'), false);
    assert.equal(isUsageTransfer(path + '-extra'), false);
  }
  assert.equal(isUsageTransfer('/functions/tud-local-admin/backup'), false);
  assert.equal(isUsageTransfer('/functions/tud-trigger-sync', 'POST'), false);
});

test('large replies keep Unicode, nulls and numeric precision and decode independently', async () => {
  const body = { success: true, data: Array.from({ length: 2000 }, (_, i) => ({
    project: '样本项目 ' + (i % 3), tokens: i, costUsd: i % 2 ? 0.00000123 : null,
  })) };
  const json = JSON.stringify(body);
  const encoded = await encodeUsageJson(json);
  assert.equal(encoded?.encoding, 'gzip');
  assert.ok(Buffer.byteLength(JSON.stringify(encoded)) < Buffer.byteLength(json) / 4);
  const first = await decodeUsageReply(encoded!);
  assert.deepEqual(first, { status: 200, body });
  (first.body as typeof body).data.length = 0;
  assert.deepEqual(await decodeUsageReply(encoded!), { status: 200, body });
});

test('small, legacy and error replies pass through and corrupted frames fail explicitly', async () => {
  assert.equal(await encodeUsageJson('{"success":true}'), undefined);
  for (const status of [200, 400, 503]) {
    const plain = { status, body: { success: status === 200 } };
    assert.equal(await decodeUsageReply(plain), plain);
  }
  for (const body of [null, '!!', 'YWJj', gzipSync('broken JSON').toString('base64')]) {
    await assert.rejects(decodeUsageReply({ status: 200, encoding: 'gzip', body }));
  }
});
