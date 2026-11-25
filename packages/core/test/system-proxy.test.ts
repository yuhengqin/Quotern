import assert from 'node:assert/strict';
import test from 'node:test';
import {
  hasExplicitEnvProxy,
  invalidateSystemProxyCache,
  isLoopbackHost,
  parseMacScutilProxy,
  parseWindowsRegistryProxy,
  resolveProxyDispatcher,
} from '../src/quota/readers/system-proxy.js';

test('parseWindowsRegistryProxy parses shared host:port and overrides', () => {
  const stdout = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7890
    ProxyOverride    REG_SZ    localhost;*.local;<local>;10.*
`;
  assert.deepEqual(parseWindowsRegistryProxy(stdout), {
    httpProxy: 'http://127.0.0.1:7890',
    httpsProxy: 'http://127.0.0.1:7890',
    noProxy: 'localhost,.local,127.0.0.1,[::1],10.*',
  });
});

test('parseWindowsRegistryProxy parses scheme-specific entries and ignores disabled proxy', () => {
  const disabled = `
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7890
`;
  assert.equal(parseWindowsRegistryProxy(disabled), null);

  const perScheme = `
    ProxyEnable    REG_DWORD    1
    ProxyServer    REG_SZ    http=http://127.0.0.1:8080;https=https://127.0.0.1:8443
`;
  assert.deepEqual(parseWindowsRegistryProxy(perScheme), {
    httpProxy: 'http://127.0.0.1:8080',
    httpsProxy: 'https://127.0.0.1:8443',
  });
});

test('parseMacScutilProxy extracts HTTP/HTTPS proxies and ExceptionsList', () => {
  const stdout = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  HTTPEnable : 1
  HTTPPort : 6152
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 6152
  HTTPSProxy : 127.0.0.1
}`;
  assert.deepEqual(parseMacScutilProxy(stdout), {
    httpProxy: 'http://127.0.0.1:6152',
    httpsProxy: 'http://127.0.0.1:6152',
    noProxy: '.local,169.254/16',
  });

  assert.equal(parseMacScutilProxy('<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n}'), null);
});

test('isLoopbackHost and hasExplicitEnvProxy detect local targets and env vars', () => {
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('sub.localhost'), true);
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('api.cursor.com'), false);

  assert.equal(hasExplicitEnvProxy({}), false);
  assert.equal(hasExplicitEnvProxy({ HTTPS_PROXY: 'http://127.0.0.1:7890' }), true);
});

test('resolveProxyDispatcher keeps loopback direct and respects QUOTERN_DISABLE_SYSTEM_PROXY', async () => {
  const prevDisable = process.env.QUOTERN_DISABLE_SYSTEM_PROXY;
  const savedProxyEnv: Record<string, string | undefined> = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    http_proxy: process.env.http_proxy,
    https_proxy: process.env.https_proxy,
  };
  delete process.env.HTTP_PROXY;
  delete process.env.HTTPS_PROXY;
  delete process.env.http_proxy;
  delete process.env.https_proxy;
  process.env.QUOTERN_DISABLE_SYSTEM_PROXY = '1';
  invalidateSystemProxyCache();
  try {
    const loopback = await resolveProxyDispatcher('http://127.0.0.1:8252/test');
    assert.equal(loopback, undefined);
    process.env.HTTPS_PROXY = 'http://127.0.0.1:7890';
    const loopbackWithProxy = await resolveProxyDispatcher('http://127.0.0.1:8252/test');
    assert.ok(loopbackWithProxy);
    delete process.env.HTTPS_PROXY;
    const external = await resolveProxyDispatcher('https://api.example.com/v1');
    assert.equal(external, undefined);
  } finally {
    if (prevDisable === undefined) delete process.env.QUOTERN_DISABLE_SYSTEM_PROXY;
    else process.env.QUOTERN_DISABLE_SYSTEM_PROXY = prevDisable;
    for (const [k, v] of Object.entries(savedProxyEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    invalidateSystemProxyCache();
  }
});
