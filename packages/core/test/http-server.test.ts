import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { Hono } from 'hono';
import { createHttpServer } from '../src/server/http-server.js';

test('IPv6 loopback dispatches health and function requests', async t => {
  const honoApp = new Hono();
  honoApp.get('*', c => c.text(c.req.path));
  const server = createHttpServer({ host: '::1', staticDir: '', honoApp });
  try {
    server.listen(0, '::1');
    await once(server, 'listening');
  } catch (error) {
    if (['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      return t.skip('IPv6 loopback unavailable');
    }
    throw error;
  }
  t.after(() => { server.close(); });
  const address = server.address();
  assert(address && typeof address === 'object');
  for (const path of ['/health', '/functions/tud-usage']) {
    const res: Response = await fetch('http://[::1]:' + address.port + path);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), path);
  }
});
