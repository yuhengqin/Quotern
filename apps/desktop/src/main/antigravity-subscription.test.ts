import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  hasCustomAntigravityConfiguration,
  parseGoogleCredentials,
  readAntigravitySubscription,
} from './antigravity-subscription';

test('reads only the official Google OAuth access token metadata', () => {
  assert.deepEqual(parseGoogleCredentials({ access_token: 'official-session-token', expiry_date: 1_900_000_000 }), {
    accessToken: 'official-session-token', expiresAt: 1_900_000_000_000,
  });
  assert.equal(parseGoogleCredentials({ refresh_token: 'not-an-access-token' }), null);
});

test('marks explicit API-key or endpoint overrides as custom Antigravity configuration', () => {
  assert.equal(hasCustomAntigravityConfiguration({}), false);
  assert.equal(hasCustomAntigravityConfiguration({ GEMINI_API_KEY: 'custom-key' }), true);
  assert.equal(hasCustomAntigravityConfiguration({ ANTIGRAVITY_BASE_URL: 'https://proxy.example.com' }), true);
});

test('Antigravity discards late responses when credentials are removed mid-flight', async (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'antigravity-logout-'));
  const geminiDir = join(fakeHome, '.gemini');
  mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    rmSync(fakeHome, { recursive: true, force: true });
  });
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;

  const credsPath = join(geminiDir, 'oauth_creds.json');
  writeFileSync(credsPath, JSON.stringify({
    access_token: 'antigravity-test-token',
    expiry_date: Date.now() + 300_000,
  }));

  let signOutDuringFetch = false;
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('loadCodeAssist')) {
      return Response.json({ currentTier: { name: 'Free' }, cloudaicompanionProject: 'proj-1' });
    }
    if (signOutDuringFetch) {
      rmSync(credsPath, { force: true });
    }
    return Response.json({
      models: {
        'gemini-pro': {
          displayName: 'Gemini Pro',
          quotaInfo: { remainingFraction: 0.25, resetTime: new Date(Date.now() + 3600_000).toISOString() },
        },
      },
    });
  };

  const first = await readAntigravitySubscription({ forceRefresh: true, fetch: mockFetch });
  assert.equal(first.status, 'ready');
  assert.equal(first.limits[0]?.usedPercent, 75);

  signOutDuringFetch = true;
  const late = await readAntigravitySubscription({ forceRefresh: true, fetch: mockFetch });
  assert.equal(late.status, 'not-signed-in');
  assert.deepEqual(late.limits, []);
});

test('Antigravity discards local IDE quota when the IDE server or account switches while Gemini OAuth stays unchanged', async (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'antigravity-ide-switch-'));
  const geminiDir = join(fakeHome, '.gemini');
  mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    rmSync(fakeHome, { recursive: true, force: true });
  });
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;

  // Gemini CLI OAuth stays logged into the same account across the entire test.
  writeFileSync(join(geminiDir, 'oauth_creds.json'), JSON.stringify({
    access_token: 'unchanged-gemini-oauth-token',
    expiry_date: Date.now() + 300_000,
  }));

  const resetIso = new Date(Date.now() + 3600_000).toISOString();
  const statusPayload = (email: string, planName: string, remainingFraction: number) => ({
    userStatus: {
      email,
      planStatus: { planInfo: { planName } },
      cascadeModelConfigData: {
        clientModelConfigs: [{
          label: 'Gemini Pro',
          modelOrAlias: { model: 'gemini-pro' },
          quotaInfo: { remainingFraction, resetTime: resetIso },
        }],
      },
    },
  });

  // Scenario 1: IDE server process/CSRF rotates from A to B while A's request is in flight.
  let activeServer = { baseUrl: 'http://127.0.0.1:41001', csrfToken: 'csrf-a' };
  let rotateDuringA = true;
  const mockFetchProcessSwitch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('http://127.0.0.1:41001')) {
      if (rotateDuringA) {
        rotateDuringA = false;
        activeServer = { baseUrl: 'http://127.0.0.1:41002', csrfToken: 'csrf-b' };
      }
      return Response.json(statusPayload('a@example.test', 'Pro', 0.25));
    }
    if (url.startsWith('http://127.0.0.1:41002')) {
      return Response.json(statusPayload('b@example.test', 'Free', 0.90));
    }
    throw new Error(`unexpected URL: ${url}`);
  };

  const duringRotation = await readAntigravitySubscription({
    forceRefresh: true,
    fetch: mockFetchProcessSwitch,
    findLocalLanguageServer: async () => activeServer,
  });
  assert.notEqual(duringRotation.status, 'ready');
  assert.deepEqual(duringRotation.limits, []);

  // Next read without forceRefresh must NOT hit a cache of A; it must query B.
  const afterRotation = await readAntigravitySubscription({
    fetch: mockFetchProcessSwitch,
    findLocalLanguageServer: async () => activeServer,
  });
  assert.equal(afterRotation.status, 'ready');
  assert.equal(afterRotation.planLabel, 'Free');
  assert.equal(afterRotation.limits[0]?.usedPercent, 10);

  // Scenario 2: Same IDE port/CSRF switches accounts in-place (A -> B mid-flight, then B -> C on next read).
  const sharedServer = { baseUrl: 'http://127.0.0.1:42000', csrfToken: 'csrf-shared' };
  let activeAccount: 'A' | 'B' | 'C' = 'A';
  let flipAtoBOnRead = true;
  const mockFetchInPlace: typeof fetch = async (input) => {
    const url = String(input);
    if (!url.startsWith(sharedServer.baseUrl)) throw new Error(`unexpected URL: ${url}`);
    if (activeAccount === 'A') {
      if (flipAtoBOnRead) {
        flipAtoBOnRead = false;
        activeAccount = 'B';
      }
      return Response.json(statusPayload('a@example.test', 'Pro', 0.25));
    }
    if (activeAccount === 'B') {
      return Response.json(statusPayload('b@example.test', 'Max', 0.60));
    }
    return Response.json(statusPayload('c@example.test', 'Ultra', 0.85));
  };

  const inPlaceSwitched = await readAntigravitySubscription({
    forceRefresh: true,
    fetch: mockFetchInPlace,
    findLocalLanguageServer: async () => sharedServer,
  });
  assert.notEqual(inPlaceSwitched.status, 'ready');
  assert.deepEqual(inPlaceSwitched.limits, []);

  const settledB = await readAntigravitySubscription({
    fetch: mockFetchInPlace,
    findLocalLanguageServer: async () => sharedServer,
  });
  assert.equal(settledB.status, 'ready');
  assert.equal(settledB.planLabel, 'Max');
  assert.equal(settledB.limits[0]?.usedPercent, 40);

  // Switching in-place to C while Gemini OAuth stays unchanged must return C without forceRefresh.
  activeAccount = 'C';
  const settledC = await readAntigravitySubscription({
    fetch: mockFetchInPlace,
    findLocalLanguageServer: async () => sharedServer,
  });
  assert.equal(settledC.status, 'ready');
  assert.equal(settledC.planLabel, 'Ultra');
  assert.equal(settledC.limits[0]?.usedPercent, 15);
});

test('Antigravity rejects late 2nd-probe responses on IDE switch and reports 503 on same account without claiming account switch', async (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'antigravity-confirm-'));
  const geminiDir = join(fakeHome, '.gemini');
  mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    rmSync(fakeHome, { recursive: true, force: true });
  });
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;

  writeFileSync(join(geminiDir, 'oauth_creds.json'), JSON.stringify({
    access_token: 'unchanged-gemini-oauth-token-2',
    expiry_date: Date.now() + 300_000,
  }));

  const resetIso = new Date(Date.now() + 3600_000).toISOString();
  const statusPayload = (email: string, planName: string, remainingFraction: number) => ({
    userStatus: {
      email,
      planStatus: { planInfo: { planName } },
      cascadeModelConfigData: {
        clientModelConfigs: [{
          label: 'Gemini Pro',
          modelOrAlias: { model: 'gemini-pro' },
          quotaInfo: { remainingFraction, resetTime: resetIso },
        }],
      },
    },
  });

  // Case A: First GetUserStatus on A succeeds; while 2nd confirmation probe is in flight, IDE switches to B.
  let currentServer = { baseUrl: 'http://127.0.0.1:43001', csrfToken: 'csrf-a' };
  let serverACalls = 0;
  const fetchSwitchOnSecondProbe: typeof fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('http://127.0.0.1:43001')) {
      serverACalls++;
      if (serverACalls === 2) {
        currentServer = { baseUrl: 'http://127.0.0.1:43002', csrfToken: 'csrf-b' };
      }
      return Response.json(statusPayload('a@example.test', 'Pro', 0.25));
    }
    if (url.startsWith('http://127.0.0.1:43002')) {
      return Response.json(statusPayload('b@example.test', 'Free', 0.80));
    }
    throw new Error(`unexpected URL: ${url}`);
  };

  const switchedSecond = await readAntigravitySubscription({
    forceRefresh: true,
    fetch: fetchSwitchOnSecondProbe,
    findLocalLanguageServer: async () => currentServer,
  });
  assert.notEqual(switchedSecond.status, 'ready');
  assert.deepEqual(switchedSecond.limits, []);

  const settledB = await readAntigravitySubscription({
    fetch: fetchSwitchOnSecondProbe,
    findLocalLanguageServer: async () => currentServer,
  });
  assert.equal(settledB.status, 'ready');
  assert.equal(settledB.planLabel, 'Free');
  assert.equal(settledB.limits[0]?.usedPercent, 20);

  // Case B: 2nd confirmation probe returns HTTP 503 on same IDE server; must report temporarily-unavailable without claiming account switch.
  const sameServer = { baseUrl: 'http://127.0.0.1:43003', csrfToken: 'csrf-same' };
  let probeCalls = 0;
  const fetch503OnSecondProbe: typeof fetch = async (input) => {
    const url = String(input);
    if (!url.startsWith(sameServer.baseUrl)) throw new Error(`unexpected URL: ${url}`);
    probeCalls++;
    if (probeCalls === 1) return Response.json(statusPayload('a@example.test', 'Pro', 0.25));
    return new Response('upstream busy', { status: 503 });
  };

  const transient503 = await readAntigravitySubscription({
    forceRefresh: true,
    fetch: fetch503OnSecondProbe,
    findLocalLanguageServer: async () => sameServer,
  });
  assert.equal(transient503.status, 'temporarily-unavailable');
  assert.deepEqual(transient503.limits, []);
  assert.doesNotMatch(transient503.message ?? '', /切换/);
  assert.match(transient503.message ?? '', /暂时无法读取/);
});

test('Antigravity discards local IDE quota when the hub disappears during the final identity check', async (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'antigravity-final-server-logout-'));
  const geminiDir = join(fakeHome, '.gemini');
  mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    rmSync(fakeHome, { recursive: true, force: true });
  });
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;

  const credsPath = join(geminiDir, 'oauth_creds.json');
  writeFileSync(credsPath, JSON.stringify({
    access_token: 'antigravity-concurrent-logout-token',
    expiry_date: Date.now() + 300_000,
  }));

  const ideServer = { baseUrl: 'http://127.0.0.1:44001', csrfToken: 'csrf-final' };
  const resetIso = new Date(Date.now() + 3600_000).toISOString();
  const mockFetch: typeof fetch = async () => Response.json({
    userStatus: {
      email: 'a@example.test',
      planStatus: { planInfo: { planName: 'Pro' } },
      cascadeModelConfigData: {
        clientModelConfigs: [{
          label: 'Gemini Pro',
          modelOrAlias: { model: 'gemini-pro' },
          quotaInfo: { remainingFraction: 0.25, resetTime: resetIso },
        }],
      },
    },
  });

  let releaseFinalServerCheck!: () => void;
  const finalServerGate = new Promise<void>((resolve) => {
    releaseFinalServerCheck = resolve;
  });
  let notifyPausedOnFinalCheck!: () => void;
  const pausedOnFinalCheck = new Promise<void>((resolve) => {
    notifyPausedOnFinalCheck = resolve;
  });

  let call1FindCount = 0;
  const call1 = readAntigravitySubscription({
    forceRefresh: true,
    fetch: mockFetch,
    findLocalLanguageServer: async () => {
      call1FindCount++;
      if (call1FindCount === 3) {
        notifyPausedOnFinalCheck();
        await finalServerGate;
      }
      return ideServer;
    },
  });

  await pausedOnFinalCheck;

  // The IDE is no longer running, and the cloud account has signed out too.
  rmSync(credsPath, { force: true });
  const call2 = await readAntigravitySubscription({
    fetch: mockFetch,
    findLocalLanguageServer: async () => null,
  });
  assert.equal(call2.status, 'temporarily-unavailable');
  assert.deepEqual(call2.limits, []);

  // Release Call 1: it must NOT return ready / 75% quota.
  releaseFinalServerCheck();
  const res1 = await call1;
  assert.equal(res1.status, 'temporarily-unavailable');
  assert.deepEqual(res1.limits, []);
});

test('reads a standalone hub without Gemini OAuth and never falls back after local failure', async t => {
  const home = mkdtempSync(join(tmpdir(), 'quotern-hub-'));
  const old = { ...process.env };
  process.env.HOME = process.env.USERPROFILE = home;
  t.after(() => { process.env = old; rmSync(home, { recursive: true, force: true }); });
  const server = { baseUrl: 'http://127.0.0.1:45678', csrfToken: 'local-test' };
  const calls: string[] = [];
  let status = 200;
  const read = () => readAntigravitySubscription({
    findLocalLanguageServer: async () => server,
    fetch: async (input, init) => {
      calls.push(String(input));
      assert.equal(new Headers(init?.headers).get('authorization'), null);
      assert.equal(init?.redirect, 'error');
      return status !== 200 ? new Response('', { status }) : Response.json({
        userStatus: { email: 'sample@example.test', cascadeModelConfigData: { clientModelConfigs: [
          { label: 'test model', quotaInfo: { remainingFraction: 0.5 } },
        ] } },
      });
    },
  });
  const snapshot = await read();
  assert.equal(snapshot.status, 'ready');
  assert.equal(snapshot.limits[0]?.usedPercent, 50);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(JSON.stringify(snapshot), /example.test|local-test/);
  mkdirSync(join(home, '.gemini', 'antigravity'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'oauth_creds.json'), JSON.stringify({ access_token: 'different-account' }));
  for (status of [403, 503]) {
    const failed = await read();
    assert.equal(failed.status, status === 403 ? 'access-denied' : 'temporarily-unavailable');
    assert.deepEqual(failed.limits, []);
  }
  assert.ok(calls.every(url => url.startsWith(server.baseUrl + '/')));
});
