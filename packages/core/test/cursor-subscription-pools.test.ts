import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  isCursorWeeklyIncludedUsage,
  mapCursorGrokBotUsage,
  mapCursorPeriodUsage,
} from '../src/quota/shared/cursor-subscription.js';
import { fetchCursorSubscription, readCursorSubscription, configureCursorSubscriptionReader } from '../src/quota/readers/cursor-subscription.js';
import {
  CURSOR_SAFE_STORAGE_PREFIX,
  CursorSafeStorageError,
  resetCursorSafeStorageCache,
  sealCursorAccessTokenForTests,
} from '../src/quota/readers/cursor-safe-storage.js';
import { quotaIdentity } from '../src/quota/readers/quota-identity.js';
import { normalizeQuotaSnapshot } from '../src/quota/shared/quota-analysis.js';

test('Cursor weekly included usage detection and period mapping', () => {
  assert.equal(isCursorWeeklyIncludedUsage({ planInfo: { includedUsagePeriod: 'INCLUDED_USAGE_PERIOD_WEEKLY' } }), true);
  assert.equal(isCursorWeeklyIncludedUsage({ included_usage_period: 2 }), true);
  assert.equal(isCursorWeeklyIncludedUsage({ includedUsagePeriod: 'weekly' }), true);
  assert.equal(isCursorWeeklyIncludedUsage({ includedUsagePeriod: 'monthly' }), false);

  assert.deepEqual(mapCursorPeriodUsage({
    billingCycleStart: '2026-10-01T00:00:00Z',
    billingCycleEnd: '2026-10-08T00:00:00Z',
    planUsage: { totalPercentUsed: 38.5 },
  }), {
    usedPercent: 38.5,
    startsAt: 1_790_812_800,
    resetsAt: 1_791_417_600,
  });
});

test('Cursor Grok Bot pool distinguishes included reset vs active trial vs absent entitlement', () => {
  const now = Date.parse('2026-10-01T00:00:00Z');
  assert.equal(mapCursorGrokBotUsage({ usagePercent: 0 }, now), null);
  assert.deepEqual(mapCursorGrokBotUsage({
    hasNonZeroIncludedLimit: true,
    usagePercent: 40,
    nextResetTimestampUtc: '2026-10-08T00:00:00Z',
  }, now), {
    usedPercent: 40,
    resetsAt: 1_791_417_600,
  });
  assert.deepEqual(mapCursorGrokBotUsage({
    includedLimitZero: true,
    usagePercent: 15,
    sandTrialExpiresAt: '2026-10-10T00:00:00Z',
  }, now), {
    usedPercent: 15,
    resetsAt: null,
    expiresAt: 1_791_590_400,
  });
});

test('fetchCursorSubscription applies weekly period usage and attaches optional Grok Bot pool', async () => {
  const snapshot = await fetchCursorSubscription(
    { userId: 'user_test', token: 'token_test' },
    async (input) => {
      const url = String(input);
      if (url.endsWith('/api/usage-summary')) {
        return Response.json({
          membershipType: 'premium',
          individualUsage: { plan: { autoPercentUsed: 0, apiPercentUsed: 0 } },
        });
      }
      if (url.endsWith('/api/dashboard/get-plan-info')) {
        return Response.json({ planInfo: { includedUsagePeriod: 'INCLUDED_USAGE_PERIOD_WEEKLY' } });
      }
      if (url.endsWith('/api/dashboard/get-current-period-usage')) {
        return Response.json({
          billingCycleEnd: '2026-10-08T00:00:00Z',
          planUsage: { totalPercentUsed: 62 },
        });
      }
      if (url.endsWith('/api/dashboard/get-sand-usage-status')) {
        return Response.json({
          hasNonZeroIncludedLimit: true,
          usagePercent: 25,
          nextResetTimestampUtc: '2026-10-08T00:00:00Z',
        });
      }
      return new Response('', { status: 404 });
    },
  );
  assert.equal(snapshot.status, 'ready');
  assert.equal(snapshot.planLabel, 'Premium');
  assert.equal(snapshot.cursorModels, null);
  assert.equal(snapshot.otherModels, null);
  assert.equal(snapshot.plan?.usedPercent, 62);
  assert.equal(snapshot.grokBot?.usedPercent, 25);

  const normalized = normalizeQuotaSnapshot('cursor', 'Cursor', snapshot);
  assert.deepEqual(normalized.windows.map(w => [w.id, w.usedPercent]), [
    ['grokBot', 25],
    ['plan', 62],
  ]);
});

test('Cursor weekly HTTP 500 never fabricates two 100% remaining pools', async (t) => {
  await assert.rejects(
    fetchCursorSubscription(
      { userId: 'user_test', token: 'token_test' },
      async (input) => {
        const url = String(input);
        if (url.endsWith('/api/usage-summary')) {
          return Response.json({
            membershipType: 'pro',
            individualUsage: { plan: { autoPercentUsed: 0, apiPercentUsed: 0 } },
          });
        }
        if (url.endsWith('/api/dashboard/get-plan-info')) {
          return Response.json({ planInfo: { includedUsagePeriod: 'INCLUDED_USAGE_PERIOD_WEEKLY' } });
        }
        if (url.endsWith('/api/dashboard/get-current-period-usage')) {
          return new Response('', { status: 500 });
        }
        return new Response('', { status: 404 });
      },
    ),
    /500/,
  );

  const dir = mkdtempSync(join(tmpdir(), 'cursor-weekly-500-'));
  const dbPath = join(dir, 'state.vscdb');
  const prevDb = process.env.CURSOR_STATE_DB_PATH;
  const prevBase = process.env.CURSOR_WEB_BASE_URL;
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
  const jwt = `eyJ.${Buffer.from('{"sub":"auth0|user_weekly_500"}').toString('base64url')}.sig`;
  db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('cursorAuth/accessToken', jwt);
  db.close();
  t.after(() => {
    if (prevDb === undefined) delete process.env.CURSOR_STATE_DB_PATH;
    else process.env.CURSOR_STATE_DB_PATH = prevDb;
    if (prevBase === undefined) delete process.env.CURSOR_WEB_BASE_URL;
    else process.env.CURSOR_WEB_BASE_URL = prevBase;
    configureCursorSubscriptionReader({});
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.CURSOR_STATE_DB_PATH = dbPath;
  delete process.env.CURSOR_WEB_BASE_URL;
  const mockFetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://cursor.com');
    if (url.pathname === '/api/usage-summary') {
      return Response.json({
        membershipType: 'pro',
        individualUsage: { plan: { autoPercentUsed: 0, apiPercentUsed: 0 } },
      });
    }
    if (url.pathname === '/api/dashboard/get-plan-info') {
      return Response.json({
        planInfo: { includedUsagePeriod: 'INCLUDED_USAGE_PERIOD_WEEKLY' },
      });
    }
    if (url.pathname === '/api/dashboard/get-current-period-usage') {
      return new Response('', { status: 500 });
    }
    return new Response('', { status: 404 });
  };
  const snapshot = await readCursorSubscription({ forceRefresh: true, fetch: mockFetch });
  assert.notEqual(snapshot.status, 'ready');
  assert.equal(snapshot.cursorModels, null);
  assert.equal(snapshot.otherModels, null);
  assert.equal(snapshot.plan, null);
  assert.equal(snapshot.hasAccount, true);
});

test('normalizeQuotaSnapshot projects Trae USD/credits amounts and Grok Bot trial expiry', () => {
  const traeGlobal = normalizeQuotaSnapshot('trae-global', 'Trae Global', {
    status: 'ready',
    planLabel: 'Pro',
    limits: [{
      id: '0-basic',
      label: '基础额度',
      usedPercent: 25,
      resetsAt: 1_800_000_000,
      amounts: { used: 12.5, total: 50, unit: 'USD' },
    }],
  });
  assert.equal(traeGlobal.windows[0]?.valueText, '$37.50 / $50.00');
  assert.equal(traeGlobal.windows[0]?.unit, 'USD');
  assert.equal(traeGlobal.windows[0]?.used, 12.5);
  assert.equal(traeGlobal.windows[0]?.limit, 50);

  const traeCn = normalizeQuotaSnapshot('trae-cn', 'Trae CN', {
    status: 'ready',
    planLabel: 'Free',
    limits: [
      { id: 'cn-0', label: '基础积分', usedPercent: 20, resetsAt: 1_800_000_000, amounts: { used: 120, total: 600, unit: 'credits' } },
      { id: 'cn-1', label: '额外积分', usedPercent: 0, resetsAt: null, unlimited: true, amounts: { used: 10, unit: 'credits' } },
    ],
  });
  assert.equal(traeCn.planLabel, 'Free');
  assert.equal(traeCn.windows[0]?.unit, 'credits');
  assert.equal(traeCn.details[0]?.valueKind, 'unlimited');

  const grokTrial = normalizeQuotaSnapshot('grokbot', 'Grok Bot', {
    status: 'ready',
    weekly: { usedPercent: 10, resetsAt: null, expiresAt: 1_800_000_000 },
  });
  assert.equal(grokTrial.windows[0]?.label, '试用');
  assert.equal(grokTrial.windows[0]?.timeKind, 'expiry');
  assert.equal(grokTrial.windows[0]?.resetsAt, 1_800_000_000);
  assert.equal(grokTrial.windows[0]?.analysisEligible, false);
});

test('readCursorSubscription invalidates 60s cache when switching accounts or signing out', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-account-switch-'));
  const dbPath = join(dir, 'state.vscdb');
  const prevDb = process.env.CURSOR_STATE_DB_PATH;
  const prevBase = process.env.CURSOR_WEB_BASE_URL;
  const writeToken = (jwt: string | null) => {
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value TEXT)');
    db.exec('DELETE FROM ItemTable');
    if (jwt !== null) db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('cursorAuth/accessToken', jwt);
    db.close();
  };
  const jwtA = `eyJ.${Buffer.from('{"sub":"auth0|user_account_A"}').toString('base64url')}.sigA`;
  const jwtB = `eyJ.${Buffer.from('{"sub":"auth0|user_account_B"}').toString('base64url')}.sigB`;
  writeToken(jwtA);

  let failB = false;
  let forceMidFlightSwitchToB = false;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://cursor.com');
    const cookie = String((init?.headers as Record<string, string> | undefined)?.Cookie ?? '');
    if (forceMidFlightSwitchToB) {
      writeToken(jwtB);
      return new Response('', { status: 500 });
    }
    const isB = cookie.includes('user_account_B');
    if (isB && failB) {
      return new Response('', { status: 500 });
    }
    if (url.pathname === '/api/usage-summary') {
      return Response.json({
        membershipType: 'pro',
        individualUsage: { plan: { autoPercentUsed: isB ? 15 : 62, apiPercentUsed: 0 } },
      });
    }
    if (url.pathname === '/api/dashboard/get-plan-info') {
      return Response.json({
        planInfo: { includedUsagePeriod: 'INCLUDED_USAGE_PERIOD_MONTHLY' },
      });
    }
    return new Response('', { status: 404 });
  };
  t.after(() => {
    if (prevDb === undefined) delete process.env.CURSOR_STATE_DB_PATH;
    else process.env.CURSOR_STATE_DB_PATH = prevDb;
    if (prevBase === undefined) delete process.env.CURSOR_WEB_BASE_URL;
    else process.env.CURSOR_WEB_BASE_URL = prevBase;
    configureCursorSubscriptionReader({});
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.CURSOR_STATE_DB_PATH = dbPath;
  delete process.env.CURSOR_WEB_BASE_URL;

  const readA = await readCursorSubscription({ forceRefresh: true, fetch: mockFetch });
  assert.equal(readA.status, 'ready');
  assert.equal(readA.stale, false);
  assert.equal(readA.cursorModels?.usedPercent, 62);

  // Switch to B and read WITHOUT forceRefresh inside the 60s cache TTL: must return B's 15% fresh reading, never A's 62%.
  writeToken(jwtB);
  const readB = await readCursorSubscription({ fetch: mockFetch });
  assert.equal(readB.status, 'ready');
  assert.equal(readB.stale, false);
  assert.equal(readB.cursorModels?.usedPercent, 15);

  // Switch back to A -> prime A's cache -> switch to B while B returns 500 -> must NOT return A's 62% as stale fallback.
  writeToken(jwtA);
  await readCursorSubscription({ forceRefresh: true, fetch: mockFetch });
  writeToken(jwtB);
  failB = true;
  const failedB = await readCursorSubscription({ forceRefresh: true, fetch: mockFetch });
  assert.equal(failedB.status, 'temporarily-unavailable');
  assert.equal(failedB.cursorModels, null);

  // Signing out must clear stale fallback immediately too.
  failB = false;
  writeToken(jwtA);
  await readCursorSubscription({ forceRefresh: true, fetch: mockFetch });
  writeToken(null);
  const signedOut = await readCursorSubscription({ fetch: mockFetch });
  assert.equal(signedOut.status, 'not-signed-in');
  assert.equal(signedOut.cursorModels, null);

  // Mid-flight switch A -> B while request fails with HTTP 500 must NEVER return A's 62% as stale or carry A's identity.
  writeToken(jwtA);
  const primedA = await readCursorSubscription({ forceRefresh: true, fetch: mockFetch });
  assert.equal(primedA.cursorModels?.usedPercent, 62);
  assert.ok(quotaIdentity(primedA));

  // Switch during HTTP 500 response inside request handler.
  forceMidFlightSwitchToB = true;
  const midFlightFailed = await readCursorSubscription({ forceRefresh: true, fetch: mockFetch });
  forceMidFlightSwitchToB = false;
  assert.equal(midFlightFailed.status, 'temporarily-unavailable');
  assert.equal(midFlightFailed.stale, false);
  assert.equal(midFlightFailed.cursorModels, null);
  assert.equal(quotaIdentity(midFlightFailed), null);

  // Switch A -> encrypted B whose token cannot be decrypted (decrypt-failed / keychain-required):
  // must NEVER return A's 62% stale cache or identity.
  for (const kind of ['decrypt-failed', 'keychain-required'] as const) {
    writeToken(jwtA);
    const freshA = await readCursorSubscription({ forceRefresh: true, fetch: mockFetch });
    assert.equal(freshA.status, 'ready');
    assert.equal(freshA.cursorModels?.usedPercent, 62);
    assert.ok(quotaIdentity(freshA));

    const encryptedB = `${CURSOR_SAFE_STORAGE_PREFIX}${Buffer.from(`v10_account_B_${kind}`).toString('base64')}`;
    writeToken(encryptedB);
    const lockedB = await readCursorSubscription({
      platform: 'darwin',
      fetch: mockFetch,
      readKeychainPassword: async () => {
        if (kind === 'keychain-required') {
          throw new CursorSafeStorageError('keychain-required', '请点击刷新并允许访问钥匙串');
        }
        return 'fixture-key';
      },
      ...(kind === 'decrypt-failed'
        ? {
            decryptString: () => {
              throw new CursorSafeStorageError('decrypt-failed', '无法解密 decrypt-failed');
            },
          }
        : {}),
    });
    assert.equal(lockedB.status, 'temporarily-unavailable');
    assert.equal(lockedB.stale, false);
    assert.equal(lockedB.plan, null);
    assert.equal(lockedB.cursorModels, null);
    assert.equal(lockedB.otherModels, null);
    assert.equal(quotaIdentity(lockedB), null);
  }
});

test('Cursor subscription refuses non-official origins without reading credentials or sending cookies', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-origin-guard-'));
  const dbPath = join(dir, 'state.vscdb');
  const prevDb = process.env.CURSOR_STATE_DB_PATH;
  const prevBase = process.env.CURSOR_WEB_BASE_URL;
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
  const jwt = `eyJ.${Buffer.from('{"sub":"auth0|user_origin_guard"}').toString('base64url')}.sig`;
  db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('cursorAuth/accessToken', jwt);
  db.close();
  t.after(() => {
    if (prevDb === undefined) delete process.env.CURSOR_STATE_DB_PATH;
    else process.env.CURSOR_STATE_DB_PATH = prevDb;
    if (prevBase === undefined) delete process.env.CURSOR_WEB_BASE_URL;
    else process.env.CURSOR_WEB_BASE_URL = prevBase;
    configureCursorSubscriptionReader({});
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.CURSOR_STATE_DB_PATH = dbPath;

  for (const badOrigin of [
    'https://evil.example',
    'http://cursor.com',
    'http://127.0.0.1:12345',
    'https://cursor.com.evil.example',
    'https://cursor.com/custom-path',
  ]) {
    process.env.CURSOR_WEB_BASE_URL = badOrigin;
    let calls = 0;
    const result = await readCursorSubscription({
      forceRefresh: true,
      fetch: async () => { calls++; return Response.json({}); },
    });
    assert.equal(result.status, 'custom-provider');
    assert.equal(calls, 0);
    await assert.rejects(
      fetchCursorSubscription({ token: jwt, userId: 'user_origin_guard' }, async () => { calls++; return Response.json({}); }),
      /Unsupported Cursor origin/,
    );
    assert.equal(calls, 0);
  }
});

test('Cursor prevents stale same-account tokens from sending late requests or wiping newer token caches', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-token-rotation-race-'));
  const dbPath = join(dir, 'state.vscdb');
  const prevDb = process.env.CURSOR_STATE_DB_PATH;
  const prevBase = process.env.CURSOR_WEB_BASE_URL;
  const writeToken = (value: string) => {
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value TEXT)');
    db.exec('DELETE FROM ItemTable');
    db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('cursorAuth/accessToken', value);
    db.close();
  };
  t.after(() => {
    resetCursorSafeStorageCache();
    if (prevDb === undefined) delete process.env.CURSOR_STATE_DB_PATH;
    else process.env.CURSOR_STATE_DB_PATH = prevDb;
    if (prevBase === undefined) delete process.env.CURSOR_WEB_BASE_URL;
    else process.env.CURSOR_WEB_BASE_URL = prevBase;
    configureCursorSubscriptionReader({});
    rmSync(dir, { recursive: true, force: true });
  });
  resetCursorSafeStorageCache();
  process.env.CURSOR_STATE_DB_PATH = dbPath;
  delete process.env.CURSOR_WEB_BASE_URL;

  const sameSubPayload = Buffer.from('{"sub":"auth0|user_same_sub"}').toString('base64url');
  const jwtOld = `eyJ.${sameSubPayload}.sigOldToken`;
  const jwtNew = `eyJ.${sameSubPayload}.sigNewToken`;

  // Scenario A: older call paused while decrypting old sealed token; newer call succeeds with new token first.
  const sealedOld = sealCursorAccessTokenForTests(jwtOld, 'fixture-key');
  writeToken(sealedOld);

  let releaseDecrypt!: () => void;
  const decryptGate = new Promise<void>((resolve) => {
    releaseDecrypt = resolve;
  });
  let notifyDecryptPaused!: () => void;
  const decryptPaused = new Promise<void>((resolve) => {
    notifyDecryptPaused = resolve;
  });

  const seenCookies: string[] = [];
  const mockFetchScenarioA: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const cookie = String((init?.headers as Record<string, string> | undefined)?.Cookie ?? '');
    if (url.pathname === '/api/usage-summary') {
      seenCookies.push(cookie);
      return Response.json({
        membershipType: 'pro',
        individualUsage: { plan: { autoPercentUsed: 20, apiPercentUsed: 0 } },
      });
    }
    if (url.pathname === '/api/dashboard/get-plan-info') {
      return Response.json({ planInfo: { includedUsagePeriod: 'INCLUDED_USAGE_PERIOD_MONTHLY' } });
    }
    return new Response('', { status: 404 });
  };

  const pausedOldCall = readCursorSubscription({
    forceRefresh: true,
    platform: 'darwin',
    fetch: mockFetchScenarioA,
    readKeychainPassword: async () => {
      notifyDecryptPaused();
      await decryptGate;
      return 'fixture-key';
    },
  });
  await decryptPaused;

  writeToken(jwtNew);
  const freshNewCall = await readCursorSubscription({
    forceRefresh: true,
    fetch: mockFetchScenarioA,
  });
  assert.equal(freshNewCall.status, 'ready');
  assert.equal(freshNewCall.cursorModels?.usedPercent, 20);

  releaseDecrypt();
  const resOldPaused = await pausedOldCall;
  assert.notEqual(resOldPaused.status, 'ready');
  assert.equal(seenCookies.some((c) => c.includes(jwtOld)), false);

  const countBeforeCachedA = seenCookies.length;
  const cachedAfterA = await readCursorSubscription({
    fetch: mockFetchScenarioA,
  });
  assert.equal(cachedAfterA.status, 'ready');
  assert.equal(cachedAfterA.cursorModels?.usedPercent, 20);
  assert.equal(seenCookies.length, countBeforeCachedA);

  // Scenario B: older in-flight request with jwtOld returns 401 after jwtNew has already cached quota.
  writeToken(jwtOld);
  let releaseOldHttp!: () => void;
  const oldHttpGate = new Promise<void>((resolve) => {
    releaseOldHttp = resolve;
  });
  let notifyOldHttpSent!: () => void;
  const oldHttpSent = new Promise<void>((resolve) => {
    notifyOldHttpSent = resolve;
  });

  let summaryCalls = 0;
  const mockFetchScenarioB: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const cookie = String((init?.headers as Record<string, string> | undefined)?.Cookie ?? '');
    if (url.pathname === '/api/usage-summary') {
      summaryCalls++;
      if (cookie.includes(jwtOld)) {
        notifyOldHttpSent();
        await oldHttpGate;
        return new Response('', { status: 401 });
      }
      return Response.json({
        membershipType: 'pro',
        individualUsage: { plan: { autoPercentUsed: 25, apiPercentUsed: 0 } },
      });
    }
    if (url.pathname === '/api/dashboard/get-plan-info') {
      return Response.json({ planInfo: { includedUsagePeriod: 'INCLUDED_USAGE_PERIOD_MONTHLY' } });
    }
    return new Response('', { status: 404 });
  };

  const inFlightOldCall = readCursorSubscription({ forceRefresh: true, fetch: mockFetchScenarioB });
  await oldHttpSent;

  writeToken(jwtNew);
  const newCall = await readCursorSubscription({ forceRefresh: true, fetch: mockFetchScenarioB });
  assert.equal(newCall.status, 'ready');
  assert.equal(newCall.cursorModels?.usedPercent, 25);

  releaseOldHttp();
  const late401Result = await inFlightOldCall;
  assert.notEqual(late401Result.status, 'ready');

  const countBeforeCachedB = summaryCalls;
  const cachedAfterB = await readCursorSubscription({ fetch: mockFetchScenarioB });
  assert.equal(cachedAfterB.status, 'ready');
  assert.equal(cachedAfterB.cursorModels?.usedPercent, 25);
  assert.equal(summaryCalls, countBeforeCachedB);
});

test('the Cursor add-on excludes the same organization pool as standalone Grok Bot', () => {
  assert.equal(mapCursorGrokBotUsage({ usagePercent: 42, includedLimitZero: false, usesPooledEnterpriseAllowance: true }), null);
});
