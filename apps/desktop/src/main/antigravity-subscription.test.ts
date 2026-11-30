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
