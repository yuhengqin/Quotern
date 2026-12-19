import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { parseAntigravityHub } from '../src/quota/readers/antigravity-subscription.js';
import { mapAntigravityModels } from '../src/quota/shared/antigravity-subscription.js';
import { findQuotaCli, discoverCliEnvironment, prependGuiNodePaths } from '../src/quota/readers/cli-runtime.js';
import { parseDeepSeekCredentials, readDeepSeekSubscription } from '../src/quota/readers/deepseek-subscription.js';
import { parseMiniMaxCredentials, readMiniMaxSubscription } from '../src/quota/readers/minimax-subscription.js';
import { fetchFreshOpenCodeSubscription } from '../src/quota/readers/opencode-subscription.js';
import { loadQoderAccount } from '../src/quota/readers/qoder-subscription.js';
import { getQuotaProviderDescriptor } from '../src/quota/shared/provider-descriptors.js';

test('the local engine uses the assigned HTTP port and never reads missing fractions as zero', () => {
  const hub = { pid: 123, httpsPort: 0, httpPort: 45678, csrfToken: 'local-fixture' };
  assert.equal(parseAntigravityHub('hub_45678.json', hub)?.baseUrl, 'http://127.0.0.1:45678');
  for (const bad of [{ pid: -1 }, { httpPort: 0 }, { httpPort: 12345 }, { csrfToken: 'x\ny' }]) {
    assert.equal(parseAntigravityHub('hub_45678.json', { ...hub, ...bad }), null);
  }
  const models = { bad: { quotaInfo: { remainingFraction: 2 } }, missing: { quotaInfo: { remainingPercentage: null } },
    one: { quotaInfo: { remainingPercentage: 1 } }, full: { quotaInfo: { remainingFraction: 1 } } };
  assert.deepEqual(mapAntigravityModels({ models }).map(row => row.usedPercent), [0, 99]);
});

test('GUI discovery keeps versioned Node bins and excludes the project and relative shims', { skip: process.platform === 'win32' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'quotern-gui-'));
  const bin = join(home, '.nvm', 'versions', 'node', 'v22', 'bin');
  await mkdir(bin, { recursive: true });
  t.after(() => rm(home, { force: true, recursive: true }));
  await writeFile(join(bin, 'node'), '', { mode: 0o755 });
  await writeFile(join(bin, 'fixture'), '', { mode: 0o755 });
  const path = prependGuiNodePaths(['.', process.cwd(), join(home, 'node_modules', '.bin'), '/usr/bin'].join(delimiter), home);
  assert.ok(!path.split(delimiter).includes('.') && !path.includes('node_modules/.bin'));
  assert.equal(await findQuotaCli('fixture', await discoverCliEnvironment(home)), await realpath(join(bin, 'fixture')));
  assert.equal(await findQuotaCli('muse', { PATH: '.', MUSE_CLI_PATH: './fixture' }), null);
});

test('the two runtimes advertise CLI, local authentication and API-key strategies', () => {
  for (const id of ['codex', 'copilot', 'minimax', 'grok'] as const) {
    assert.ok(getQuotaProviderDescriptor(id).strategies.some(strategy => strategy.kind === 'official-cli'));
  }
  assert.ok(getQuotaProviderDescriptor('antigravity').authMethods.includes('local-session'));
  assert.ok(getQuotaProviderDescriptor('opencode').authMethods.includes('api-key'));
});

test('DeepSeek reads dedicated API keys, preserves currencies, and invalidates late balances', async t => {
  const old = { ...process.env }, original = globalThis.fetch;
  const root = await mkdtemp(join(tmpdir(), 'quotern-balance-'));
  t.after(async () => { process.env = old; globalThis.fetch = original; await rm(root, { recursive: true, force: true }); });
  delete process.env.DEEPSEEK_BASE_URL;
  delete process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_HOME = join(root, 'deepseek');
  process.env.OPENCODE_HOME = root;
  const file = join(root, 'auth.json');
  const setKey = (key: string) => writeFile(file, JSON.stringify({ deepseek: { type: 'api', key } }));
  assert.equal(parseDeepSeekCredentials({ access_token: 'not-an-api-key-token' }), null);
  assert.equal(parseDeepSeekCredentials({ type: 'oauth', key: 'not-an-api-key-token' }), null);
  await setKey('first-key-fixture');
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'https://api.deepseek.com/user/balance');
    assert.equal(init?.redirect, 'error');
    if (++calls === 2) await setKey('second-key-fixture');
    return Response.json({ is_available: true, balance_infos: [
      { currency: 'CNY', total_balance: '2.50', granted_balance: '1' },
      { currency: 'USD', total_balance: '0' },
    ] });
  };
  assert.deepEqual((await readDeepSeekSubscription()).limits.map(row => [row.currency, row.remaining]), [['CNY', 2.5], ['USD', 0]]);
  assert.deepEqual((await readDeepSeekSubscription({ forceRefresh: true })).limits, []);
  assert.equal((await readDeepSeekSubscription()).status, 'ready');
  assert.equal(calls, 3);
  await rm(file);
  assert.equal((await readDeepSeekSubscription()).status, 'authorization-required');
});

test('MiniMax refuses ambiguous accounts and never infers China from a substring in a key', async t => {
  const old = { ...process.env }, original = globalThis.fetch;
  const root = await mkdtemp(join(tmpdir(), 'quotern-minimax-'));
  t.after(async () => { process.env = old; globalThis.fetch = original; await rm(root, { recursive: true, force: true }); });
  process.env.MINIMAX_CODE_HOME = process.env.OPENCODE_HOME = root;
  delete process.env.MINIMAX_CODE_BASE_URL;
  assert.equal(parseMiniMaxCredentials({ type: 'api', key: 'sk-cp-somecnvalue' })?.region, 'global');
  const client = join(root, 'auth', 'prod', 'global', 'client');
  await mkdir(client, { recursive: true });
  const first = { accessToken: 'first-user-test-fixture' };
  const file = join(client, 'auth.json');
  await writeFile(file, JSON.stringify({ records: { first, second: { accessToken: 'second-user-test-fixture' } } }));
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('', { status: 500 }); };
  assert.equal((await readMiniMaxSubscription()).status, 'unsupported-account');
  assert.equal(calls, 0);
  await writeFile(file, JSON.stringify({ records: { first } }));
  globalThis.fetch = async () => Response.json({ model_remains: [{ model_name: 'general', current_interval_used_percent: '14%' }] });
  assert.equal((await readMiniMaxSubscription()).limits[0]?.usedPercent, 14);
  globalThis.fetch = async () => Response.json({ has_token_plan: false });
  assert.equal((await readMiniMaxSubscription({ forceRefresh: true })).status, 'unsupported-plan');
  await rm(file);
  assert.deepEqual((await readMiniMaxSubscription()).limits, []);
});

test('an OpenCode entitlement error is distinct from a generic permission failure', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const read = () => fetchFreshOpenCodeSubscription({ token: 'fixture' });
  globalThis.fetch = async () => Response.json({ error: { type: 'EntitlementError', message: 'OpenCode Go subscription required.' } }, { status: 403 });
  assert.equal((await read()).status, 'unsupported-plan');
  globalThis.fetch = async () => new Response('', { status: 403 });
  assert.equal((await read()).status, 'access-denied');
  globalThis.fetch = async () => Response.json({ usage: { weekly: { percent: -2 } } });
  assert.deepEqual((await read()).limits, []);
});

test('Qoder respects the configured CLI home and does not silently fall back from an override', async t => {
  const old = { ...process.env };
  const root = await mkdtemp(join(tmpdir(), 'quotern-qoder-'));
  t.after(async () => { process.env = old; await rm(root, { recursive: true, force: true }); });
  process.env.QODER_CONFIG_DIR = root;
  delete process.env.QODER_SERVICE_ACCOUNT_KEY;
  delete process.env.QODER_PERSONAL_ACCESS_TOKEN;
  await mkdir(join(root, '.auth'));
  await writeFile(join(root, '.auth', 'user'), JSON.stringify({ token: 'fixture-user-login-session' }));
  const load = () => loadQoderAccount({ readAppAuth: async () => null });
  const current = await load();
  assert.ok('token' in current);
  process.env.QODER_PERSONAL_ACCESS_TOKEN = 'override';
  assert.equal(await current.validateIdentity?.(), false);
  const next = await load();
  assert.ok('status' in next && next.status === 'custom-provider');
});

test('Finder PATH discovers the ChatGPT bundle without putting its helpers on PATH', {
  skip: process.platform !== 'darwin' || !existsSync('/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'),
}, async () => {
  const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
  assert.equal(await findQuotaCli('codex', env), '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex');
  assert.equal(await findQuotaCli('codex-code-mode-host', env), null);
});
