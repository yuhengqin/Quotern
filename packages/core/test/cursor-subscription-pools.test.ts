import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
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
import { CURSOR_SAFE_STORAGE_PREFIX, CursorSafeStorageError } from '../src/quota/readers/cursor-safe-storage.js';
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
  // Seed Cursor reader via direct plaintext token wrapped with test local decryptor.
  const server = createServer((req, res) => {
    if (req.url === '/api/usage-summary') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        membershipType: 'pro',
        individualUsage: { plan: { autoPercentUsed: 0, apiPercentUsed: 0 } },
      }));
      return;
    }
    if (req.url === '/api/dashboard/get-plan-info') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        planInfo: { includedUsagePeriod: 'INCLUDED_USAGE_PERIOD_WEEKLY' },
      }));
      return;
    }
    if (req.url === '/api/dashboard/get-current-period-usage') {
      res.writeHead(500).end();
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    if (prevDb === undefined) delete process.env.CURSOR_STATE_DB_PATH;
    else process.env.CURSOR_STATE_DB_PATH = prevDb;
    if (prevBase === undefined) delete process.env.CURSOR_WEB_BASE_URL;
    else process.env.CURSOR_WEB_BASE_URL = prevBase;
    configureCursorSubscriptionReader({});
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.CURSOR_STATE_DB_PATH = dbPath;
  process.env.CURSOR_WEB_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const snapshot = await readCursorSubscription({ forceRefresh: true });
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
  const server = createServer((req, res) => {
    const cookie = String(req.headers.cookie ?? '');
    const isB = cookie.includes('user_account_B');
    if (isB && failB) {
      res.writeHead(500).end();
      return;
    }
    if (req.url === '/api/usage-summary') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        membershipType: 'pro',
        individualUsage: { plan: { autoPercentUsed: isB ? 15 : 62, apiPercentUsed: 0 } },
      }));
      return;
    }
    if (req.url === '/api/dashboard/get-plan-info') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        planInfo: { includedUsagePeriod: 'INCLUDED_USAGE_PERIOD_MONTHLY' },
      }));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    if (prevDb === undefined) delete process.env.CURSOR_STATE_DB_PATH;
    else process.env.CURSOR_STATE_DB_PATH = prevDb;
    if (prevBase === undefined) delete process.env.CURSOR_WEB_BASE_URL;
    else process.env.CURSOR_WEB_BASE_URL = prevBase;
    configureCursorSubscriptionReader({});
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.CURSOR_STATE_DB_PATH = dbPath;
  process.env.CURSOR_WEB_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const readA = await readCursorSubscription({ forceRefresh: true });
  assert.equal(readA.status, 'ready');
  assert.equal(readA.stale, false);
  assert.equal(readA.cursorModels?.usedPercent, 62);

  // Switch to B and read WITHOUT forceRefresh inside the 60s cache TTL: must return B's 15% fresh reading, never A's 62%.
  writeToken(jwtB);
  const readB = await readCursorSubscription();
  assert.equal(readB.status, 'ready');
  assert.equal(readB.stale, false);
  assert.equal(readB.cursorModels?.usedPercent, 15);

  // Switch back to A -> prime A's cache -> switch to B while B returns 500 -> must NOT return A's 62% as stale fallback.
  writeToken(jwtA);
  await readCursorSubscription({ forceRefresh: true });
  writeToken(jwtB);
  failB = true;
  const failedB = await readCursorSubscription({ forceRefresh: true });
  assert.equal(failedB.status, 'temporarily-unavailable');
  assert.equal(failedB.cursorModels, null);

  // Signing out must clear stale fallback immediately too.
  failB = false;
  writeToken(jwtA);
  await readCursorSubscription({ forceRefresh: true });
  writeToken(null);
  const signedOut = await readCursorSubscription();
  assert.equal(signedOut.status, 'not-signed-in');
  assert.equal(signedOut.cursorModels, null);

  // Mid-flight switch A -> B while request fails with HTTP 500 must NEVER return A's 62% as stale or carry A's identity.
  writeToken(jwtA);
  const primedA = await readCursorSubscription({ forceRefresh: true });
  assert.equal(primedA.cursorModels?.usedPercent, 62);
  assert.ok(quotaIdentity(primedA));

  // Switch during HTTP 500 response inside request handler.
  failB = false;
  const origListeners = server.listeners('request').slice();
  server.removeAllListeners('request');
  server.on('request', (_req, res) => {
    writeToken(jwtB);
    res.writeHead(500).end();
  });
  const midFlightFailed = await readCursorSubscription({ forceRefresh: true });
  server.removeAllListeners('request');
  for (const listener of origListeners) server.on('request', listener as (...args: unknown[]) => void);
  assert.equal(midFlightFailed.status, 'temporarily-unavailable');
  assert.equal(midFlightFailed.stale, false);
  assert.equal(midFlightFailed.cursorModels, null);
  assert.equal(quotaIdentity(midFlightFailed), null);

  // Switch A -> encrypted B whose token cannot be decrypted (decrypt-failed / keychain-required):
  // must NEVER return A's 62% stale cache or identity.
  for (const kind of ['decrypt-failed', 'keychain-required'] as const) {
    writeToken(jwtA);
    const freshA = await readCursorSubscription({ forceRefresh: true });
    assert.equal(freshA.status, 'ready');
    assert.equal(freshA.cursorModels?.usedPercent, 62);
    assert.ok(quotaIdentity(freshA));

    const encryptedB = `${CURSOR_SAFE_STORAGE_PREFIX}${Buffer.from(`v10_account_B_${kind}`).toString('base64')}`;
    writeToken(encryptedB);
    const lockedB = await readCursorSubscription({
      platform: 'darwin',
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
