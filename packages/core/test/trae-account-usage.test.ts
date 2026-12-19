import assert from 'node:assert/strict';
import { createCipheriv, createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { decodeTraeAuth, parseTraeAccount, readTraeAccount, traeAccountRequest, TRAE_USAGE_COLLECTOR } from '../src/parsers/trae-account.js';
import { fetchTraeUsage, traeUsageBuckets } from '../src/parsers/trae-usage.js';
import { syncTraeApi, replaceTraeSnapshot } from '../src/sync/trae-api.js';
import { syncTrae } from '../src/sync/index.js';
import { mapTraeCnEntitlements, mapTraeGlobalEntitlements } from '../src/quota/shared/trae-subscription.js';
import { createTraeSubscriptionReader } from '../src/quota/readers/trae-subscription.js';
import { aggregateForIngest } from '../src/aggregate.js';
import { computeRowCost, computeTokens } from '../src/pricing/index.js';
import { appendBuckets, loadBucketsForRange } from '../src/queue/index.js';

const now = Date.parse('2026-11-05T12:00:00Z');
const since = '2026-11-01T00:00:00.000Z';
const session = (id = 'session-1', prompt = 1000) => ({
  session_id: id,
  model_name: 'Claude Sonnet 4.5',
  usage_time: now / 1000 - 3600,
  dollar_float: 0.2,
  extra_info: { input_token: prompt, output_token: 20, cache_read_token: 100, cache_write_token: 0 },
});
const auth = { token: 'fixture-trae-token-never-a-real-secret', userId: 'fixture-account', region: 'sg' };
const account = parseTraeAccount(auth)!;

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'quotern-trae-api-'));
  const home = join(directory, 'trae');
  const storage = join(home, 'User', 'globalStorage', 'storage.json');
  await mkdir(join(home, 'User', 'globalStorage'), { recursive: true });
  const saved = process.env.TRAE_HOME;
  process.env.TRAE_HOME = home;
  t.after(async () => {
    if (saved === undefined) delete process.env.TRAE_HOME;
    else process.env.TRAE_HOME = saved;
    await rm(directory, { recursive: true, force: true });
  });
  const login = async (value: unknown) => writeFile(storage, JSON.stringify({ 'iCubeAuthInfo://icube.cloudide': value }));
  await login(auth);
  return { directory, login, storage };
}

test('Trae login accepts canonical JSON and rejects unrelated API keys and corrupt ciphertext', () => {
  assert.equal(parseTraeAccount(JSON.stringify(auth))?.identity, account.identity);
  assert.equal(parseTraeAccount({ ...auth, token: 'rotated-fixture-token-long-enough' })?.identity, account.identity);
  assert.notEqual(parseTraeAccount({ ...auth, userId: 'other-account' })?.identity, account.identity);
  assert.equal(parseTraeAccount({ apiKey: auth.token }), null);
  assert.throws(() => decodeTraeAuth(Buffer.alloc(118).toString('base64')));
  assert.throws(() => parseTraeAccount({ ...auth, region: 'cn' }));
  assert.equal(parseTraeAccount({ ...auth, region: 'us' })?.origin, 'https://api-us-east.trae.ai');
  assert.equal(parseTraeAccount({ ...auth, userRegion: { region: 'SG', _aiRegion: 'US' } })?.origin, 'https://api-us-east.trae.ai');
  assert.equal(parseTraeAccount({ ...auth, account: { uidRegion: 'US' } })?.origin, 'https://api-us-east.trae.ai');
  assert.equal(parseTraeAccount({ ...auth, aiRegion: 'US' })?.origin, 'https://api-us-east.trae.ai');
  assert.throws(() => parseTraeAccount({ ...auth, userRegion: { _aiRegion: 'CN' } }), /REGION_UNSUPPORTED/);
});

test('Trae byteCrypto login verifies the SHA-512 prefix and never modifies IDE files', async (t) => {
  const password = Buffer.from('4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524f49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58', 'hex');
  const salt = Buffer.alloc(32, 0xaa);
  const material = createHash('sha512').update(createHash('sha512').update(salt).digest()).update(password).digest();
  const data = Buffer.from(JSON.stringify(auth));
  const cipher = createCipheriv('aes-128-cbc', material.subarray(0, 16), material.subarray(16, 32));
  const encrypted = Buffer.concat([Buffer.from([116, 99, 5, 16, 0, 0]), salt, cipher.update(Buffer.concat([createHash('sha512').update(data).digest(), data])), cipher.final()]);
  assert.deepEqual(decodeTraeAuth(encrypted.toString('base64')), auth);
  encrypted[45] = encrypted[45]! ^ 1;
  assert.throws(() => decodeTraeAuth(encrypted.toString('base64')));
  const { storage, login } = await fixture(t);
  await login(encrypted.toString('base64'));
  encrypted[45] = encrypted[45]! ^ 1;
  await login(encrypted.toString('base64'));
  const original = await readFile(storage, 'utf8');
  assert.equal((await readTraeAccount())?.identity, account.identity);
  assert.equal(await readFile(storage, 'utf8'), original);
});

test('usage normalizes cached input without double counting, keeps vendor cost, and does not invent requests', () => {
  const [row] = traeUsageBuckets([session(), session()], Date.parse(since) / 1000, now / 1000);
  assert.equal(row!.total_tokens, 1020);
  assert.equal(computeTokens(row!), 1020);
  assert.equal(row!.input_tokens, 900);
  assert.equal(row!.cached_input_tokens, 100);
  assert.equal(row!.conversation_count, 0);
  assert.equal(row!.local_metrics?.requestCountComplete, false);
  assert.equal(computeRowCost(row!), 0.2);
  assert.equal(computeRowCost({ ...row!, reported_cost_usd: 0 }), 0);
  assert.equal(aggregateForIngest([row!]).length, 0);
  assert.equal(row!.project, 'unknown');
  assert.equal(row!.collector, TRAE_USAGE_COLLECTOR);
  const write = session();
  write.extra_info.cache_write_token = 1;
  assert.throws(() => traeUsageBuckets([write], 0, now / 1000), /UNVERIFIED/);
  const invalid = session();
  invalid.extra_info.input_token = -1;
  assert.throws(() => traeUsageBuckets([invalid], 0, now / 1000), /FORMAT/);
});

test('Trae pagination continues without total, authenticates only to the billing region, and rejects partial snapshots', async () => {
  let calls = 0;
  const rows = await fetchTraeUsage(account, since, {
    now,
    pageDelayMs: 0,
    fetcher: async (input, init) => {
      assert.match(String(input), /^https:\/\/api-sg-central\.trae\.ai\//);
      assert.equal(init?.redirect, 'error');
      assert.equal(new Headers(init?.headers).get('Authorization'), `Cloud-IDE-JWT ${auth.token}`);
      const request = JSON.parse(String(init?.body));
      assert.equal(request.page_size, 20);
      assert.equal(request.page_num, ++calls);
      assert.deepEqual(request.usage_type, [5, 6]);
      return Response.json({ user_usage_group_by_sessions: calls <= 2 ? [session(`session-${calls}`)] : [] });
    },
  });
  assert.equal(calls, 3);
  assert.equal(rows[0]!.total_tokens, 2040);
  await assert.rejects(fetchTraeUsage(account, since, { now, pageDelayMs: 0, fetcher: async () => Response.json({ total: 5, user_usage_group_by_sessions: [] }) }), /INCOMPLETE/);
  await assert.rejects(fetchTraeUsage(account, since, { now, pageDelayMs: 0, fetcher: async () => Response.json({ user_usage_group_by_sessions: [session()] }) }), /STALLED/);
  await assert.rejects(traeAccountRequest(account, 'user_current_entitlement_list', {}, async () => new Response('', { status: 401 })), /AUTH_EXPIRED/);
  await assert.rejects(traeAccountRequest(account, 'user_current_entitlement_list', {}, async () => Response.json({ code: 403 })), /ACCESS_DENIED/);
});

test('Trae usage bisects oversized windows instead of permanently failing', async () => {
  let calls = 0;
  const rows = await fetchTraeUsage(account, since, {
    now,
    pageDelayMs: 0,
    maxPages: 2,
    fetcher: async (_input, init) => {
      const request = JSON.parse(String(init?.body));
      calls += 1;
      const span = request.end_time - request.start_time;
      if (span > 2 * 24 * 60 * 60) {
        return Response.json({
          total: 100,
          user_usage_group_by_sessions: [session(`wide-${request.page_num}-${request.start_time}`)],
        });
      }
      return Response.json({
        total: 1,
        user_usage_group_by_sessions:
          request.page_num === 1 ? [session(`ok-${request.start_time}`)] : [],
      });
    },
  });
  assert.ok(calls > 3);
  assert.ok(rows.length >= 1);
  assert.ok(rows.every((row) => row.total_tokens > 0));
});

test('absolute snapshots retract moved/removed buckets and replace legacy global rows while preserving CN', () => {
  const rows = traeUsageBuckets([session()], 0, now / 1000);
  const cn = { ...rows[0]!, collector: 'trae-cn-ide' };
  const legacy = { ...rows[0]!, collector: 'trae-ide' };
  const changes = replaceTraeSnapshot([...rows, cn, legacy], [], since);
  assert.equal(changes.length, 2);
  assert.ok(changes.every((row) => row.total_tokens === 0));
  assert.deepEqual(replaceTraeSnapshot(rows, rows, since), []);
});

test('sync persists replaceable snapshots, throttles polls, preserves failures, and replays without duplication', async (t) => {
  const { directory } = await fixture(t);
  let calls = 0;
  let fail = false;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (fail) throw new Error('fixture outage');
    return Response.json({ user_usage_group_by_sessions: [session()], total: 1 });
  });
  const [old] = traeUsageBuckets([session()], 0, now / 1000);
  await appendBuckets(directory, [{ ...old!, collector: 'trae-ide' }]);
  const first = await syncTraeApi(directory, since, 60_000);
  assert.equal(first.ownsGlobal, true);
  assert.equal(first.result.bucketsWritten, 2);
  await syncTraeApi(directory, since, 60_000);
  assert.equal(calls, 1);
  assert.equal((await syncTraeApi(directory, since)).result.bucketsWritten, 0);
  fail = true;
  const bad = await syncTraeApi(directory, since);
  assert.ok(bad.result.error);
  assert.equal(bad.result.bucketsWritten, 0);
  const queued = await loadBucketsForRange(directory, since);
  assert.equal(queued.reduce((sum, row) => sum + computeTokens(row), 0), 1020);
  assert.ok(!(await readFile(join(directory, 'trae-usage-state.json'), 'utf8')).includes(auth.token));
});

test('maps Trae Global USD entitlements and Trae CN credits including unlimited packs', () => {
  const future = Math.floor(now / 1000) + 86400;
  const globalMapped = mapTraeGlobalEntitlements({
    user_entitlement_pack_list: [
      {
        is_hide: false,
        entitlement_base_info: {
          product_type: 1,
          end_time: future,
          product_extra: { subscription_extra: { quota: { basic_usage_limit: 50, bonus_usage_limit: 10 } } },
        },
        usage: { basic_usage_amount: 12.5, bonus_usage_amount: 2.5 },
      },
      {
        is_hide: true,
        entitlement_base_info: { product_type: 6, end_time: future, product_extra: { subscription_extra: { quota: { basic_usage_limit: 100 } } } },
        usage: { basic_usage_amount: 0 },
      },
    ],
  }, now);
  assert.equal(globalMapped.planLabel, 'Pro');
  assert.equal(globalMapped.limits.length, 2);
  assert.deepEqual(globalMapped.limits[0], {
    id: '0-basic',
    label: '基础额度',
    usedPercent: 25,
    resetsAt: future,
    amounts: { used: 12.5, total: 50, unit: 'USD' },
  });
  assert.deepEqual(globalMapped.limits[1], {
    id: '0-bonus',
    label: '奖励额度',
    usedPercent: 25,
    resetsAt: future,
    amounts: { used: 2.5, total: 10, unit: 'USD' },
  });

  const cnMapped = mapTraeCnEntitlements({
    user_entitlement_pack_list: [
      {
        entitlement_base_info: { product_type: 4, end_time: future, quota: { credits_limit: 600 } },
        usage: { credits_amount: 150 },
      },
      {
        entitlement_base_info: { product_type: 5, end_time: future, quota: { credits_limit: -1 } },
        usage: { credits_amount: 33 },
      },
    ],
  }, now);
  assert.equal(cnMapped.planLabel, 'Pro+');
  assert.deepEqual(cnMapped.limits[0], {
    id: 'cn-0',
    label: '基础积分',
    usedPercent: 25,
    resetsAt: future,
    amounts: { used: 150, total: 600, unit: 'credits' },
  });
  assert.deepEqual(cnMapped.limits[1], {
    id: 'cn-1',
    label: '额外积分',
    usedPercent: 0,
    resetsAt: future,
    unlimited: true,
    amounts: { used: 33, unit: 'credits' },
  });
});

test('createTraeSubscriptionReader caches per identity and surfaces expired auth', async (t) => {
  await fixture(t);
  const future = Math.floor(Date.now() / 1000) + 86400;
  let calls = 0;
  let expire = false;
  const reader = createTraeSubscriptionReader('global', async () => {
    calls += 1;
    if (expire) return new Response('', { status: 401 });
    return Response.json({
      user_entitlement_pack_list: [{
        entitlement_base_info: {
          product_type: 1,
          end_time: future,
          product_extra: { subscription_extra: { quota: { basic_usage_limit: 20 } } },
        },
        usage: { basic_usage_amount: 5 },
      }],
    });
  });

  const first = await reader();
  assert.equal(first.status, 'ready');
  assert.equal(first.planLabel, 'Pro');
  assert.equal(first.limits[0]?.usedPercent, 25);
  assert.equal(calls, 1);

  const cached = await reader();
  assert.equal(cached.status, 'ready');
  assert.equal(calls, 1);

  expire = true;
  const expired = await reader({ forceRefresh: true });
  assert.equal(expired.status, 'expired');
  assert.equal(calls, 2);
});

test('Trae pagination overlap rejects incomplete snapshot without zeroing existing history', async (t) => {
  const { directory } = await fixture(t);
  const existingRows = traeUsageBuckets([
    session('session-a', 100),
    session('session-b', 200),
    session('session-c', 500),
  ], 0, now / 1000);
  await appendBuckets(directory, existingRows);

  t.mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (body.page_num === 1) {
      return Response.json({ total: 3, user_usage_group_by_sessions: [session('session-a', 100), session('session-b', 200)] });
    }
    return Response.json({ total: 3, user_usage_group_by_sessions: [session('session-b', 200)] });
  });

  const failed = await syncTraeApi(directory, since);
  assert.ok(failed.result.error);
  assert.equal(failed.result.bucketsWritten, 0);

  const buckets = await loadBucketsForRange(directory, since);
  assert.equal(buckets.reduce((sum, row) => sum + computeTokens(row), 0), 860);
});

test('Trae API falls back to local DB on first failure and restores local collection on sign-out', async (t) => {
  const { directory, login } = await fixture(t);

  // First API failure without prior API snapshot must not own global collection.
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 500 }));
  const firstFail = await syncTraeApi(directory, since);
  assert.equal(firstFail.ownsGlobal, false);
  assert.ok(firstFail.result.error);

  // Once API succeeds, ownsGlobal becomes true and persisted identity is stored.
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ total: 1, user_usage_group_by_sessions: [session('session-a', 100)] }));
  const ok = await syncTraeApi(directory, since);
  assert.equal(ok.ownsGlobal, true);
  assert.equal(JSON.parse(await readFile(join(directory, 'trae-usage-state.json'), 'utf8')).identity, account.identity);

  // Signing out clears API ownership and restores local DB collection.
  await login(null);
  const afterLogout = await syncTraeApi(directory, since);
  assert.equal(afterLogout.ownsGlobal, false);
  assert.equal(JSON.parse(await readFile(join(directory, 'trae-usage-state.json'), 'utf8')).identity ?? undefined, undefined);
});

test('Trae pagination rejects empty trailing page without total when prior page total exceeds collected rows', async (t) => {
  const { directory } = await fixture(t);
  const existingRows = traeUsageBuckets([
    session('session-a', 100),
    session('session-b', 200),
    session('session-c', 500),
  ], 0, now / 1000);
  await appendBuckets(directory, existingRows);

  t.mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (body.page_num === 1) {
      return Response.json({ total: 3, user_usage_group_by_sessions: [session('session-a', 100), session('session-b', 200)] });
    }
    return Response.json({ user_usage_group_by_sessions: [] });
  });

  const failed = await syncTraeApi(directory, since);
  assert.ok(failed.result.error);
  assert.equal(failed.result.bucketsWritten, 0);

  const buckets = await loadBucketsForRange(directory, since);
  assert.equal(buckets.reduce((sum, row) => sum + computeTokens(row), 0), 860);
});

test('syncTrae retracts API snapshot on sign-out only when local global SQLite is readable, preventing 100->200 double count', async (t) => {
  const { directory, login } = await fixture(t);
  const dbPath = join(directory, 'trae-global-plain.db');
  const prevEnv = process.env.TRAE_DECRYPTED_DB_TRAE_IDE;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.TRAE_DECRYPTED_DB_TRAE_IDE;
    else process.env.TRAE_DECRYPTED_DB_TRAE_IDE = prevEnv;
  });

  const turnIso = new Date(now - 3600_000).toISOString();
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE chat_turn (id TEXT PRIMARY KEY, context TEXT, created_at TEXT, project_path TEXT)');
  db.prepare('INSERT INTO chat_turn VALUES (?, ?, ?, ?)').run(
    'turn-1',
    JSON.stringify({
      token_usage: { prompt_tokens: 80, completion_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_tokens: 0 },
      model_info: { model: 'Claude Sonnet 4.5' },
    }),
    turnIso,
    '/demo/project',
  );
  db.close();

  const apiTurn = {
    session_id: 'session-100',
    model_name: 'Claude Sonnet 4.5',
    usage_time: Math.floor((now - 3600_000) / 1000),
    dollar_float: 0.1,
    extra_info: { input_token: 80, output_token: 20, cache_read_token: 0, cache_write_token: 0 },
  };
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ total: 1, user_usage_group_by_sessions: [apiTurn] }),
  );

  const cfg = { deviceId: 'test', hostname: 'test-host', dataDir: directory, statsSince: since, localCollectSince: since };
  const online = await syncTrae(directory, cfg);
  assert.equal(online.bucketsWritten, 1);
  assert.equal(
    (await loadBucketsForRange(directory, since)).reduce((s, r) => s + computeTokens(r), 0),
    100,
  );

  // Preserve an unrelated CN row to make sure retracting global API never touches CN.
  const [cnRow] = traeUsageBuckets([apiTurn], 0, now / 1000);
  await appendBuckets(directory, [{ ...cnRow!, collector: 'trae-cn-ide', project: 'cn-only' }]);

  // Sign out while local SQLite IS readable: retract API row and re-ingest local 100 -> total remains 100 (not 200).
  await login(null);
  process.env.TRAE_DECRYPTED_DB_TRAE_IDE = dbPath;
  await syncTrae(directory, cfg);
  const afterFallback = await loadBucketsForRange(directory, since);
  const globalTokensAfterFallback = afterFallback
    .filter((r) => r.collector !== 'trae-cn-ide')
    .reduce((s, r) => s + computeTokens(r), 0);
  assert.equal(globalTokensAfterFallback, 100);
  assert.equal(
    afterFallback.filter((r) => r.collector === 'trae-cn-ide').reduce((s, r) => s + computeTokens(r), 0),
    100,
  );

  // Subsequent idle sync keeps 100 without re-emitting.
  await syncTrae(directory, cfg);
  const afterSecondRound = (await loadBucketsForRange(directory, since))
    .filter((r) => r.collector !== 'trae-cn-ide')
    .reduce((s, r) => s + computeTokens(r), 0);
  assert.equal(afterSecondRound, 100);

  // Separate check: signing out WITHOUT any readable local DB retains API history.
  delete process.env.TRAE_DECRYPTED_DB_TRAE_IDE;
  const dir2 = await mkdtemp(join(tmpdir(), 'quotern-trae-nokey-'));
  t.after(() => rm(dir2, { recursive: true, force: true }));
  const cfg2 = { deviceId: 'test', hostname: 'test-host', dataDir: dir2, statsSince: since, localCollectSince: since };
  await login(auth);
  await syncTrae(dir2, cfg2);
  await login(null);
  await syncTrae(dir2, cfg2);
  assert.equal(
    (await loadBucketsForRange(dir2, since)).reduce((s, r) => s + computeTokens(r), 0),
    100,
  );

  // Separate check 1A: local DB missing chat_turn table must NOT retract 100 tokens / $1 API history on logout.
  const dirMissingTable = await mkdtemp(join(tmpdir(), 'quotern-trae-no-table-'));
  t.after(() => rm(dirMissingTable, { recursive: true, force: true }));
  const cfgMissing = { deviceId: 'test', hostname: 'test-host', dataDir: dirMissingTable, statsSince: since, localCollectSince: since };
  const brokenDb = join(dirMissingTable, 'broken-trae.db');
  const dbObj = new DatabaseSync(brokenDb);
  dbObj.exec('CREATE TABLE unrelated (id TEXT PRIMARY KEY)');
  dbObj.close();
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      total: 1,
      user_usage_group_by_sessions: [{ ...apiTurn, dollar_float: 1 }],
    }),
  );
  await login(auth);
  await syncTrae(dirMissingTable, cfgMissing);
  await login(null);
  process.env.TRAE_DECRYPTED_DB_TRAE_IDE = brokenDb;
  await syncTrae(dirMissingTable, cfgMissing);
  const retainedBuckets = await loadBucketsForRange(dirMissingTable, since);
  assert.equal(retainedBuckets.reduce((s, r) => s + computeTokens(r), 0), 100);
  assert.equal(retainedBuckets.reduce((s, r) => s + computeRowCost(r), 0), 1);

  // Separate check 1B: local 100 tokens -> login & sync empty API [] -> logout with readable SQLite restores 100 tokens.
  delete process.env.TRAE_DECRYPTED_DB_TRAE_IDE;
  const dirEmptyApi = await mkdtemp(join(tmpdir(), 'quotern-trae-empty-api-'));
  t.after(() => rm(dirEmptyApi, { recursive: true, force: true }));
  const cfgEmpty = { deviceId: 'test', hostname: 'test-host', dataDir: dirEmptyApi, statsSince: since, localCollectSince: since };
  await login(null);
  process.env.TRAE_DECRYPTED_DB_TRAE_IDE = dbPath;
  await syncTrae(dirEmptyApi, cfgEmpty);
  assert.equal(
    (await loadBucketsForRange(dirEmptyApi, since)).reduce((s, r) => s + computeTokens(r), 0),
    100,
  );
  t.mock.method(globalThis, 'fetch', async () => Response.json({ total: 0, user_usage_group_by_sessions: [] }));
  await login(auth);
  await syncTrae(dirEmptyApi, cfgEmpty);
  assert.equal(
    (await loadBucketsForRange(dirEmptyApi, since)).reduce((s, r) => s + computeTokens(r), 0),
    0,
  );
  await login(null);
  await syncTrae(dirEmptyApi, cfgEmpty);
  assert.equal(
    (await loadBucketsForRange(dirEmptyApi, since)).reduce((s, r) => s + computeTokens(r), 0),
    100,
  );
});

test('syncTrae preserves older non-overlapping API day on logout and stays idempotent if interrupted before retraction', async (t) => {
  const { directory, login } = await fixture(t);
  const prevEnv = process.env.TRAE_DECRYPTED_DB_TRAE_IDE;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.TRAE_DECRYPTED_DB_TRAE_IDE;
    else process.env.TRAE_DECRYPTED_DB_TRAE_IDE = prevEnv;
  });

  // Case 1A: API holds Day 1 (100 tokens / $2) + Day 2 (100 tokens / $1); local DB only keeps Day 2.
  const day1Iso = '2026-11-04T04:00:00.000Z';
  const day2Iso = '2026-11-05T04:00:00.000Z';
  const day1ApiTurn = {
    session_id: 'session-day1',
    model_name: 'Claude Sonnet 4.5',
    usage_time: Math.floor(Date.parse(day1Iso) / 1000),
    dollar_float: 2,
    extra_info: { input_token: 80, output_token: 20, cache_read_token: 0, cache_write_token: 0 },
  };
  const day2ApiTurn = {
    session_id: 'session-day2',
    model_name: 'Claude Sonnet 4.5',
    usage_time: Math.floor(Date.parse(day2Iso) / 1000),
    dollar_float: 1,
    extra_info: { input_token: 80, output_token: 20, cache_read_token: 0, cache_write_token: 0 },
  };
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ total: 2, user_usage_group_by_sessions: [day1ApiTurn, day2ApiTurn] }),
  );
  const cfg = { deviceId: 'test', hostname: 'test-host', dataDir: directory, statsSince: since, localCollectSince: since };
  await syncTrae(directory, cfg);

  const initialBuckets = await loadBucketsForRange(directory, since);
  assert.equal(initialBuckets.reduce((s, r) => s + computeTokens(r), 0), 200);
  assert.equal(initialBuckets.reduce((s, r) => s + computeRowCost(r), 0), 3);

  const dbPath = join(directory, 'trae-day2-only.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE chat_turn (id TEXT PRIMARY KEY, context TEXT, created_at TEXT, project_path TEXT)');
  db.prepare('INSERT INTO chat_turn VALUES (?, ?, ?, ?)').run(
    'turn-day2',
    JSON.stringify({
      token_usage: { prompt_tokens: 80, completion_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_tokens: 0 },
      model_info: { model: 'Claude Sonnet 4.5' },
    }),
    day2Iso,
    '/demo/project',
  );
  db.close();

  await login(null);
  process.env.TRAE_DECRYPTED_DB_TRAE_IDE = dbPath;
  await syncTrae(directory, cfg);
  await syncTrae(directory, cfg);

  const afterLogout = await loadBucketsForRange(directory, since);
  assert.equal(afterLogout.reduce((s, r) => s + computeTokens(r), 0), 200);
  const day1Remaining = afterLogout.filter((r) => r.hour_start.startsWith('2026-11-04'));
  assert.equal(day1Remaining.reduce((s, r) => s + computeTokens(r), 0), 100);
  assert.equal(day1Remaining.reduce((s, r) => s + computeRowCost(r), 0), 2);
  const day2Remaining = afterLogout.filter((r) => r.hour_start.startsWith('2026-11-05'));
  assert.equal(day2Remaining.reduce((s, r) => s + computeTokens(r), 0), 100);

  // Case 1B: Crash between writing local trae-ide bucket and retracting API bucket; retry keeps total at 100 (never 200).
  const retryDir = await mkdtemp(join(tmpdir(), 'quotern-trae-crash-retry-'));
  t.after(() => rm(retryDir, { recursive: true, force: true }));
  const cfgRetry = { deviceId: 'test', hostname: 'test-host', dataDir: retryDir, statsSince: since, localCollectSince: since };
  const apiBuckets = traeUsageBuckets([day2ApiTurn], 0, now / 1000);
  const localAlreadyWritten = apiBuckets.map((b) => ({
    ...b,
    collector: 'trae-ide',
    project: 'project',
  }));
  await appendBuckets(retryDir, [...apiBuckets, ...localAlreadyWritten]);
  await syncTrae(retryDir, cfgRetry);
  await syncTrae(retryDir, cfgRetry);
  const afterRetry = await loadBucketsForRange(retryDir, since);
  assert.equal(afterRetry.reduce((s, r) => s + computeTokens(r), 0), 100);
});

test('Trae switches only the queried interval and traces partial local-day replacement', async t => {
  const { directory, login } = await fixture(t);
  const oldDay = { ...session('earlier'), usage_time: now / 1000 - 3 * 86400 };
  let rows = [oldDay, session()];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ total: rows.length, user_usage_group_by_sessions: rows }));
  await syncTraeApi(directory, since);
  await login({ ...auth, userId: 'other-account' });
  rows = [session()];
  const changed = await syncTraeApi(directory, '2026-11-04T00:00:00.000Z');
  assert.equal(changed.result.bucketsWritten, 1);
  const values = () => loadBucketsForRange(directory, since);
  assert.equal((await values()).reduce((sum, b) => sum + b.total_tokens, 0), 2040);
  const { readUsageTrace } = await import('../src/usage-history.js');
  const cfg = { deviceId: 'test', hostname: 'test-host', dataDir: directory, statsSince: since, localCollectSince: since };
  await writeFile(join(directory, 'config.json'), JSON.stringify(cfg));
  const trace = () => readUsageTrace(directory, { all: true }, { now: new Date(now) });
  assert.equal((await trace()).attribution.accounts.length, 2);
  await login(null);
  const path = join(directory, 'partial.db'), prev = process.env.TRAE_DECRYPTED_DB_TRAE_IDE;
  t.after(() => {
    if (prev === undefined) delete process.env.TRAE_DECRYPTED_DB_TRAE_IDE;
    else process.env.TRAE_DECRYPTED_DB_TRAE_IDE = prev;
  });
  process.env.TRAE_DECRYPTED_DB_TRAE_IDE = path;
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE chat_turn (id TEXT PRIMARY KEY, context TEXT, created_at TEXT)');
  db.prepare('INSERT INTO chat_turn VALUES (?, ?, ?)').run('local', JSON.stringify({ token_usage: { prompt_tokens: 4, completion_tokens: 1 } }), new Date(now).toISOString());
  db.close();
  await syncTrae(directory, cfg);
  assert.equal((await syncTrae(directory, cfg)).bucketsWritten, 0);
  const local = await trace();
  assert.equal(local.summary.tokens, 1025);
  assert.equal(local.attribution.unknownAccountTokens, 5);
  assert.ok(local.records.some(r => r.revisions.some(v => v.deltaTokens === -1020 && v.changes.includes('evidence'))));
});

test('Trae never turns opaque credentials into an account or falls back on a failed switch', async t => {
  const { directory, login } = await fixture(t);
  await login({ token: auth.token });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ total: 1, user_usage_group_by_sessions: [session()] }));
  await syncTraeApi(directory, since);
  const [row] = await loadBucketsForRange(directory, since);
  assert.deepEqual(row?.snapshot, { basis: 'trae-api' });
  await login(auth);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 500 }));
  const failed = await syncTraeApi(directory, since);
  assert.equal(failed.ownsGlobal, true);
  assert.ok(failed.result.error);
  assert.deepEqual(await loadBucketsForRange(directory, since), [row]);
});

test('Trae restored API history survives unavailable exports and unreadable login until confirmed sign-out', async t => {
  const { directory, login, storage } = await fixture(t);
  const { createDataBackup, restoreDataBackup } = await import('../src/backup.js');
  const cfg = { deviceId: 'fixture', hostname: 'fixture', dataDir: directory, statsSince: since, localCollectSince: since };
  await writeFile(join(directory, 'config.json'), JSON.stringify(cfg));
  const row = session('online', 100);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ total: 1, user_usage_group_by_sessions: [row] }));
  await syncTrae(directory, cfg);
  const target = join(directory, 'restored');
  await restoreDataBackup(await createDataBackup(directory), target);
  const prev = process.env.TRAE_DECRYPTED_DB_TRAE_IDE;
  t.after(() => {
    if (prev === undefined) delete process.env.TRAE_DECRYPTED_DB_TRAE_IDE;
    else process.env.TRAE_DECRYPTED_DB_TRAE_IDE = prev;
  });
  const path = join(directory, 'partial-restore.db');
  process.env.TRAE_DECRYPTED_DB_TRAE_IDE = path;
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE chat_turn (id TEXT PRIMARY KEY, context TEXT, created_at TEXT)');
  db.prepare('INSERT INTO chat_turn VALUES (?, ?, ?)').run('local', JSON.stringify({ token_usage: { prompt_tokens: 4, completion_tokens: 1 } }), new Date(now).toISOString());
  db.close();
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 503 }));
  const sync = async (dataDir: string, poll = false) => {
    const result = await syncTrae(dataDir, { ...cfg, dataDir }, poll ? { cursorMinFetchIntervalMs: 1 } : undefined);
    const tokens = (await loadBucketsForRange(dataDir, since)).reduce((sum, b) => sum + computeTokens(b), 0);
    return { result, tokens };
  };
  const failed = await sync(target);
  assert.ok(failed.result.error);
  assert.equal(failed.tokens, 120);
  assert.equal((await sync(target, true)).tokens, 120);
  await writeFile(storage, '{');
  const unreadable = await sync(directory);
  assert.match(unreadable.result.error ?? '', /登录状态/);
  assert.equal(unreadable.tokens, 120);
  assert.equal((await sync(target)).tokens, 120);
  await login({ ...auth, token: 'truncated' });
  assert.match((await sync(target)).result.error ?? '', /登录状态/);
  assert.equal((await sync(directory)).tokens, 120);
  assert.equal((await sync(target)).tokens, 120);
  await login(null);
  assert.equal((await sync(target)).tokens, 5);
  assert.equal((await sync(target)).result.bucketsWritten, 0);
});
