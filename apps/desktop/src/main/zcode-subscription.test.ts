import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { decryptZcodeCredential, extractBillingPlan, readZcodeSubscription } from './zcode-subscription';

function encrypt(plain: string, secret: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', createHash('sha256').update(secret).digest(), nonce);
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `enc:v1:${nonce.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${ciphertext.toString('base64url')}`;
}

test('decrypts ZCode credentials only with the current device secret', () => {
  const encrypted = encrypt('zcode-jwt', 'current-device-secret');
  assert.equal(decryptZcodeCredential(encrypted, 'current-device-secret'), 'zcode-jwt');
  assert.equal(decryptZcodeCredential(encrypted, 'other-device-secret'), null);
});

test('maps an active ZCode billing tier without exposing plan payload', () => {
  assert.equal(extractBillingPlan({
    data: { plans: [{ status: 'active', plan_id: 'zai-pro-monthly' }] },
  }), 'Pro');
  assert.equal(extractBillingPlan({ data: { plans: [] } }), null);
});

test('never reads OpenCode auth.json credentials or leaks them to ZCode endpoints', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'zcode-no-opencode-'));
  const openCodeDir = path.join(root, 'opencode');
  const zcodeDir = path.join(root, 'zcode-missing');
  const prevOpenCode = process.env.OPENCODE_HOME;
  const prevZcode = process.env.ZCODE_HOME;
  t.after(() => {
    if (prevOpenCode === undefined) delete process.env.OPENCODE_HOME;
    else process.env.OPENCODE_HOME = prevOpenCode;
    if (prevZcode === undefined) delete process.env.ZCODE_HOME;
    else process.env.ZCODE_HOME = prevZcode;
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(openCodeDir, { recursive: true });
  writeFileSync(path.join(openCodeDir, 'auth.json'), JSON.stringify({
    zai: { token: 'opencode-zai-credential-1234567890' },
    zhipuai: { apiKey: 'opencode-bigmodel-credential-1234567890' },
  }));
  process.env.OPENCODE_HOME = openCodeDir;
  process.env.ZCODE_HOME = zcodeDir;

  let calls = 0;
  const snapshot = await readZcodeSubscription({
    forceRefresh: true,
    fetch: async () => { calls++; return Response.json({}); },
  });
  assert.equal(snapshot.status, 'not-installed');
  assert.equal(calls, 0);
});

test('ZCode discards late quota responses when signed out mid-flight', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'zcode-logout-'));
  const zcodeDir = path.join(root, 'zcode');
  const prevZcode = process.env.ZCODE_HOME;
  const prevSecret = process.env.ZCODE_CREDENTIAL_SECRET;
  t.after(() => {
    if (prevZcode === undefined) delete process.env.ZCODE_HOME;
    else process.env.ZCODE_HOME = prevZcode;
    if (prevSecret === undefined) delete process.env.ZCODE_CREDENTIAL_SECRET;
    else process.env.ZCODE_CREDENTIAL_SECRET = prevSecret;
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(path.join(zcodeDir, 'v2'), { recursive: true });
  process.env.ZCODE_HOME = zcodeDir;
  process.env.ZCODE_CREDENTIAL_SECRET = 'test-zcode-secret';
  writeFileSync(path.join(zcodeDir, 'v2', 'config.json'), JSON.stringify({
    provider: { 'builtin:zai': { enabled: true } },
  }));
  const credFile = path.join(zcodeDir, 'v2', 'credentials.json');
  writeFileSync(credFile, JSON.stringify({
    'oauth:active_provider': 'zai',
    zcodejwttoken: encrypt('zcode-jwt-token-1234567890123456', 'test-zcode-secret'),
  }));

  let signOutDuringFetch = false;
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (signOutDuringFetch) {
      writeFileSync(credFile, JSON.stringify({}));
    }
    if (url.includes('billing/current')) {
      return Response.json({ data: { plans: [{ status: 'active', plan_id: 'zai-pro-monthly' }] } });
    }
    return Response.json({
      data: {
        limits: [{
          type: 'TOKENS_LIMIT',
          unit: 3,
          number: 5,
          percentage: 75,
          nextResetTime: Date.now() + 3600_000,
        }],
      },
    });
  };

  const first = await readZcodeSubscription({ forceRefresh: true, fetch: mockFetch });
  assert.equal(first.status, 'ready');
  assert.equal(first.limits[0]?.usedPercent, 75);

  signOutDuringFetch = true;
  const late = await readZcodeSubscription({ forceRefresh: true, fetch: mockFetch });
  assert.equal(late.status, 'not-signed-in');
  assert.deepEqual(late.limits, []);
});

test('ZCode never lets concurrent refreshes on account B hit account A cache or clobber account B state', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'zcode-concurrent-ab-'));
  const zcodeDir = path.join(root, 'zcode');
  const prevZcode = process.env.ZCODE_HOME;
  const prevSecret = process.env.ZCODE_CREDENTIAL_SECRET;
  t.after(() => {
    if (prevZcode === undefined) delete process.env.ZCODE_HOME;
    else process.env.ZCODE_HOME = prevZcode;
    if (prevSecret === undefined) delete process.env.ZCODE_CREDENTIAL_SECRET;
    else process.env.ZCODE_CREDENTIAL_SECRET = prevSecret;
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(path.join(zcodeDir, 'v2'), { recursive: true });
  process.env.ZCODE_HOME = zcodeDir;
  process.env.ZCODE_CREDENTIAL_SECRET = 'test-zcode-secret';
  writeFileSync(path.join(zcodeDir, 'v2', 'config.json'), JSON.stringify({
    provider: { 'builtin:zai': { enabled: true } },
  }));

  const tokenA = 'zcode-jwt-account-a-1234567890123456';
  const tokenB = 'zcode-jwt-account-b-1234567890123456';
  const credFile = path.join(zcodeDir, 'v2', 'credentials.json');
  const writeAccount = (token: string) => {
    writeFileSync(credFile, JSON.stringify({
      'oauth:active_provider': 'zai',
      zcodejwttoken: encrypt(token, 'test-zcode-secret'),
    }));
  };

  let releaseHoldA!: () => void;
  const holdA = new Promise<void>((resolve) => {
    releaseHoldA = resolve;
  });
  let holdNextTokenARequest = false;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? '';
    const isA = auth.includes(tokenA);
    if (isA && holdNextTokenARequest && url.includes('quota/limit')) {
      await holdA;
    }
    if (url.includes('billing/current')) {
      return Response.json({
        data: { plans: [{ status: 'active', plan_id: isA ? 'zai-pro-monthly' : 'zai-max-monthly' }] },
      });
    }
    return Response.json({
      data: {
        limits: [{
          type: 'TOKENS_LIMIT',
          unit: 3,
          number: 5,
          percentage: isA ? 75 : 15,
          nextResetTime: Date.now() + 3600_000,
        }],
      },
    });
  };

  // Warm account A first so lastSuccess holds A's 75% snapshot.
  writeAccount(tokenA);
  const warmA = await readZcodeSubscription({ forceRefresh: true, fetch: mockFetch });
  assert.equal(warmA.status, 'ready');
  assert.equal(warmA.planLabel, 'Pro');
  assert.equal(warmA.limits[0]?.usedPercent, 75);

  // Start a slow refresh on A, switch disk auth to B, then fire direct concurrent calls for B while A resolves.
  holdNextTokenARequest = true;
  const refreshA = readZcodeSubscription({ forceRefresh: true, fetch: mockFetch });
  await new Promise((resolve) => setTimeout(resolve, 15));

  writeAccount(tokenB);
  holdNextTokenARequest = false;
  const concurrentB1 = readZcodeSubscription({ fetch: mockFetch });
  const concurrentB2 = readZcodeSubscription({ fetch: mockFetch });
  releaseHoldA();

  const [resA, resB1, resB2] = await Promise.all([refreshA, concurrentB1, concurrentB2]);
  assert.notEqual(resA.status, 'ready');
  assert.deepEqual(resA.limits, []);

  assert.equal(resB1.status, 'ready');
  assert.equal(resB1.planLabel, 'Max');
  assert.equal(resB1.limits[0]?.usedPercent, 15);

  assert.equal(resB2.status, 'ready');
  assert.equal(resB2.planLabel, 'Max');
  assert.equal(resB2.limits[0]?.usedPercent, 15);

  // Cached follow-up read for B must return B's cache, never A's 75%.
  const cachedB = await readZcodeSubscription({ fetch: mockFetch });
  assert.equal(cachedB.status, 'ready');
  assert.equal(cachedB.planLabel, 'Max');
  assert.equal(cachedB.limits[0]?.usedPercent, 15);
});

test('ZCode handles same-account out-of-order concurrent reads without false account-switch errors', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'zcode-same-ooo-'));
  const zcodeDir = path.join(root, 'zcode');
  const prevZcode = process.env.ZCODE_HOME;
  const prevSecret = process.env.ZCODE_CREDENTIAL_SECRET;
  t.after(() => {
    if (prevZcode === undefined) delete process.env.ZCODE_HOME;
    else process.env.ZCODE_HOME = prevZcode;
    if (prevSecret === undefined) delete process.env.ZCODE_CREDENTIAL_SECRET;
    else process.env.ZCODE_CREDENTIAL_SECRET = prevSecret;
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(path.join(zcodeDir, 'v2'), { recursive: true });
  process.env.ZCODE_HOME = zcodeDir;
  process.env.ZCODE_CREDENTIAL_SECRET = 'test-zcode-secret';
  writeFileSync(path.join(zcodeDir, 'v2', 'config.json'), JSON.stringify({
    provider: { 'builtin:zai': { enabled: true } },
  }));
  writeFileSync(path.join(zcodeDir, 'v2', 'credentials.json'), JSON.stringify({
    'oauth:active_provider': 'zai',
    zcodejwttoken: encrypt('zcode-same-account-jwt-1234567890', 'test-zcode-secret'),
  }));

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('billing/current')) {
      return Response.json({ data: { plans: [{ status: 'active', plan_id: 'zai-pro-monthly' }] } });
    }
    return Response.json({
      data: {
        limits: [{
          type: 'TOKENS_LIMIT',
          unit: 3,
          number: 5,
          percentage: 42,
          nextResetTime: Date.now() + 3600_000,
        }],
      },
    });
  };

  let releaseSlowCall!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlowCall = resolve;
  });
  let slowEntered = false;
  let notifySlowEntered!: () => void;
  const slowEnteredPromise = new Promise<void>((resolve) => {
    notifySlowEntered = resolve;
  });

  const call1 = readZcodeSubscription({
    forceRefresh: true,
    fetch: mockFetch,
    readFile: async (filePath) => {
      if (!slowEntered && filePath.endsWith('credentials.json')) {
        slowEntered = true;
        notifySlowEntered();
        await slowGate;
      }
      return readFile(filePath, 'utf8');
    },
  });
  await slowEnteredPromise;

  // Call 2 finishes reading & fetching before Call 1 resumes from readFile.
  const call2 = await readZcodeSubscription({ forceRefresh: true, fetch: mockFetch });
  assert.equal(call2.status, 'ready');
  assert.equal(call2.limits[0]?.usedPercent, 42);

  releaseSlowCall();
  const res1 = await call1;
  assert.equal(res1.status, 'ready');
  assert.equal(res1.limits[0]?.usedPercent, 42);
});

test('ZCode suppresses network calls when an older read resumes after a newer read confirmed logout', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'zcode-stale-after-logout-'));
  const zcodeDir = path.join(root, 'zcode');
  const prevZcode = process.env.ZCODE_HOME;
  const prevSecret = process.env.ZCODE_CREDENTIAL_SECRET;
  t.after(() => {
    if (prevZcode === undefined) delete process.env.ZCODE_HOME;
    else process.env.ZCODE_HOME = prevZcode;
    if (prevSecret === undefined) delete process.env.ZCODE_CREDENTIAL_SECRET;
    else process.env.ZCODE_CREDENTIAL_SECRET = prevSecret;
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(path.join(zcodeDir, 'v2'), { recursive: true });
  process.env.ZCODE_HOME = zcodeDir;
  process.env.ZCODE_CREDENTIAL_SECRET = 'test-zcode-secret';
  writeFileSync(path.join(zcodeDir, 'v2', 'config.json'), JSON.stringify({
    provider: { 'builtin:zai': { enabled: true } },
  }));
  const credFile = path.join(zcodeDir, 'v2', 'credentials.json');
  writeFileSync(credFile, JSON.stringify({
    'oauth:active_provider': 'zai',
    zcodejwttoken: encrypt('zcode-stale-jwt-1234567890123456', 'test-zcode-secret'),
  }));

  let fetchCalls = 0;
  const mockFetch: typeof fetch = async () => {
    fetchCalls++;
    return Response.json({});
  };

  let releaseCall1!: () => void;
  const call1Gate = new Promise<void>((resolve) => {
    releaseCall1 = resolve;
  });
  let call1Paused = false;
  let notifyCall1Paused!: () => void;
  const call1PausedPromise = new Promise<void>((resolve) => {
    notifyCall1Paused = resolve;
  });

  // Call 1 reads valid credentials.json, then pauses on config.json before checking provider.
  const call1 = readZcodeSubscription({
    forceRefresh: true,
    fetch: mockFetch,
    readFile: async (filePath) => {
      const content = await readFile(filePath, 'utf8');
      if (!call1Paused && filePath.endsWith('config.json')) {
        call1Paused = true;
        notifyCall1Paused();
        await call1Gate;
      }
      return content;
    },
  });
  await call1PausedPromise;

  // Sign out on disk and let Call 2 observe and commit the logout state.
  writeFileSync(credFile, JSON.stringify({}));
  const call2 = await readZcodeSubscription({ fetch: mockFetch });
  assert.equal(call2.status, 'not-signed-in');

  // Resume Call 1: it already held stale credentials, so it must abort without making any HTTP request.
  releaseCall1();
  const res1 = await call1;
  assert.equal(res1.status, 'not-signed-in');
  assert.deepEqual(res1.limits, []);
  assert.equal(fetchCalls, 0);
});


test('ZCode never substitutes a different region and treats billing as optional', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'zcode-region-'));
  const old = { ...process.env };
  t.after(() => { process.env = old; rmSync(home, { recursive: true, force: true }); });
  process.env.ZCODE_HOME = home;
  process.env.ZCODE_CREDENTIAL_SECRET = 'fixture';
  mkdirSync(path.join(home, 'v2'));
  writeFileSync(path.join(home, 'v2', 'config.json'), JSON.stringify({ provider: { 'builtin:zai': { enabled: true } } }));
  const file = path.join(home, 'v2', 'credentials.json');
  const base = { 'oauth:active_provider': 'zai', 'oauth:bigmodel:access_token': encrypt('foreign-credential-fixture', 'fixture') };
  writeFileSync(file, JSON.stringify(base));
  let requests = 0;
  const read = (status: number) => readZcodeSubscription({ forceRefresh: true, fetch: async (url, init) => {
    requests++;
    assert.doesNotMatch(new Headers(init?.headers).get('authorization') ?? '', /foreign/);
    if (String(url).includes('/billing/')) throw Error('offline');
    return Response.json({ data: { limits: [
      { type: 'TOKENS_LIMIT', unit: 3, percentage: 42 }, { type: 'TOKENS_LIMIT', unit: 6, percentage: null },
    ] } }, { status });
  } });
  assert.equal((await read(200)).status, 'not-signed-in');
  assert.equal(requests, 0);
  writeFileSync(file, JSON.stringify({ ...base, 'oauth:zai:access_token': encrypt('current-credential-fixture', 'fixture') }));
  assert.deepEqual((await read(200)).limits.map(limit => limit.usedPercent), [42]);
  assert.equal((await read(401)).status, 'expired');
  assert.equal((await read(403)).status, 'access-denied');
});
