import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseOmpIncremental } from '../src/parsers/omp.js';
import { parsePiIncremental } from '../src/parsers/pi.js';
import { extractSessionObservation } from '../src/session-observation.js';
import { classifyClaudeAuthStatus } from '../src/quota/readers/claude-subscription.js';
import { parseClaudeUsageResult } from '../src/quota/readers/claude-usage-parser.js';
import { mapCodexUsage } from '../src/quota/readers/codex-subscription.js';
import { markQuotaEvidence, observationsFromOMPRows, quotaEvidence, selectQuotaObservation } from '../src/quota/readers/quota-observations.js';
import { parseOpenCodeCredentials, readOpenCodeSubscription } from '../src/quota/readers/opencode-subscription.js';
import { grokCredentialKey } from '../src/quota/readers/grok-subscription.js';
import { mapOpenCodeUsage } from '../src/quota/shared/opencode-subscription.js';
import { mapGrokBilling } from '../src/quota/shared/grok-subscription.js';

const timestamp = '2026-12-12T00:00:00.000Z';
const now = Date.parse(timestamp) / 1000;

// Only synthetic values. Release provenance and scope are listed in docs/quota-management.md.
test('Codex 0.177.3 keeps cumulative rollout usage separate from account window percentages', () => {
  const total = { input_tokens: 100, cached_input_tokens: 30, output_tokens: 20, reasoning_output_tokens: 8, total_tokens: 120 };
  const event = extractSessionObservation('codex', { type: 'event_msg', timestamp,
    payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: total } } }, { sessionId: 'fixture' });
  assert.equal(event?.tokens, 120);
  assert.deepEqual(event?.tokenParts, { input_tokens: 70, cached_input_tokens: 30, cache_creation_input_tokens: 0,
    output_tokens: 12, reasoning_output_tokens: 8 });
  const usage = mapCodexUsage({ rate_limit: { primary_window: { used_percent: 1, limit_window_seconds: 604800, reset_at: now + 30 } } });
  assert.deepEqual(usage.windows.map(w => [w.id, w.usedPercent, w.resetsAt]), [['account:604800', 1, now + 30]]);
});

test('Claude Code 2.1.346 distinguishes assistant usage, post-compaction occupancy and CLI cost summaries', () => {
  const ctx = { sessionId: 'fixture' };
  const event = extractSessionObservation('claude', { type: 'assistant', timestamp, message: { id: 'a', usage: {
    input_tokens: 33, output_tokens: 12, cache_read_input_tokens: 5, cache_creation_input_tokens: 2,
  } } }, ctx);
  assert.equal(event?.tokens, 52);
  const compact = extractSessionObservation('claude', { type: 'system', subtype: 'compact_boundary', timestamp,
    compactMetadata: { trigger: 'manual', preTokens: 52, postTokens: 490 } }, ctx);
  assert.equal(compact?.context?.usedTokens, 490);
  assert.equal(compact?.tokens, 0);
  assert.equal(classifyClaudeAuthStatus({ loggedIn: true, authMethod: 'oauth_token', apiProvider: 'firstParty' }), 'official');
  const usage = (result: string) => parseClaudeUsageResult(JSON.stringify({ type: 'result', is_error: false, result }));
  assert.equal(usage('Total cost: $0.00\nUsage: 0 input, 0 output').windows?.length, 0);
  assert.equal(usage('Current session: 12% used').fiveHour?.usedPercent, 12);
});

for (const source of ['pi', 'omp'] as const) {
  test(source + ' splits reasoning from inclusive output in both incremental buckets and sessions', async t => {
    const home = await mkdtemp(join(tmpdir(), 'quotern-contract-'));
    const variable = source === 'omp' ? 'AI_USAGE_OMP_AGENT_DIR' : 'PI_CODING_AGENT_DIR';
    const previous = process.env[variable];
    t.after(async () => {
      if (previous === undefined) delete process.env[variable]; else process.env[variable] = previous;
      await rm(home, { recursive: true, force: true });
    });
    process.env[variable] = home;
    const dir = join(home, 'sessions', 'fixture');
    await mkdir(dir, { recursive: true });
    const usage = { input: 100, output: 20, cacheRead: 30, cacheWrite: 5, totalTokens: 155,
      [source === 'pi' ? 'reasoning' : 'reasoningTokens']: 8 };
    const row = { type: 'message', timestamp, id: 'm', message: { role: 'assistant', provider: 'openai-codex', model: 'fixture', usage } };
    await writeFile(join(dir, 'sample.jsonl'), JSON.stringify(row) + '\n');
    const parse = source === 'pi' ? parsePiIncremental : parseOmpIncremental;
    const { result, cursors } = await parse({}, timestamp);
    const bucket = result.buckets[0]!;
    assert.deepEqual([bucket.input_tokens, bucket.cached_input_tokens, bucket.cache_creation_input_tokens,
      bucket.output_tokens, bucket.reasoning_output_tokens, bucket.total_tokens], [100, 30, 5, 12, 8, 155]);
    assert.equal((await parse(cursors, timestamp)).result.eventsParsed, 0);
    const event = extractSessionObservation(source, row, { sessionId: 'fixture' });
    assert.equal(event?.tokens, 155);
    assert.equal(event?.billing.service, 'openai');
    assert.equal(event?.tokenParts?.output_tokens, 12);
    assert.equal(event?.tokenParts?.reasoning_output_tokens, 8);
  });
}

test('OMP 19.5.1 keeps additional Codex limits separate from account windows with the same duration', () => {
  const shared = { provider: 'openai-codex', account_id: 'a', account_key: 'oauth|account:a',
    recorded_at: now * 1000, resets_at: (now + 60) * 1000 };
  const [observation] = observationsFromOMPRows([
    { ...shared, limit_id: 'openai-codex:spark:primary', window_label: '5 hours', used_fraction: 0.96 },
    { ...shared, limit_id: 'openai-codex:primary', window_label: '5 hours', used_fraction: 0.25 },
    { ...shared, limit_id: 'openai-codex:secondary', window_label: '7 days', used_fraction: 0.5 },
  ], now);
  assert.deepEqual(observation!.snapshot.windows.map(w => [w.id, w.usedPercent, w.resetsAt]), [
    ['feature:spark:18000', 96, now + 60], ['account:18000', 25, now + 60], ['account:604800', 50, now + 60],
  ]);
  const native = markQuotaEvidence({ fetchedAt: now - 1 }, { source: 'native', observer: 'fixture', observedAt: now - 1, identityVerified: true },
    { service: 'openai', accountId: 'a' });
  const [feature] = observationsFromOMPRows([
    { ...shared, limit_id: 'openai-codex:spark:primary', window_label: '5 hours', used_fraction: 0.96 },
  ], now);
  assert.equal(selectQuotaObservation(native, [feature!.snapshot], now), native);
  const [mixed] = observationsFromOMPRows([
    { ...shared, limit_id: 'openai-codex:spark:primary', window_label: '5 hours', used_fraction: 0.96 },
    { ...shared, recorded_at: (now - 2) * 1000, limit_id: 'openai-codex:primary', window_label: '5 hours', used_fraction: 0.1 },
  ], now);
  assert.equal(selectQuotaObservation(native, [mixed!.snapshot], now), native);
  assert.equal(observationsFromOMPRows([{ ...shared, limit_id: 'openai-codex:primary', window_label: 'Primary window', used_fraction: 0 }], now).length, 0);
});

test('OMP Claude account ID is not proof of the organization', () => {
  const row = { provider: 'anthropic', account_id: 'user', email: 'a@example.test', limit_id: 'anthropic:5h',
    used_fraction: 0.3, recorded_at: now * 1000 };
  const verified = (key: string) => quotaEvidence(observationsFromOMPRows([{ ...row, account_key: key }], now)[0]?.snapshot)?.identityVerified;
  assert.equal(verified('oauth|account:user'), false);
  assert.equal(verified('oauth|account:user|org:one'), true);
  assert.equal(verified('oauth|account:user|org:one|selected-org:two'), false);
  const native = markQuotaEvidence({ fetchedAt: now - 1 }, { source: 'native', observer: 'fixture', observedAt: now - 1, identityVerified: true },
    { service: 'anthropic', email: row.email, organizationId: 'one' });
  const sample = (org: string) => observationsFromOMPRows([{ ...row, account_key: 'oauth|account:user|org:' + org }], now)[0]!.snapshot;
  assert.equal(selectQuotaObservation(native, [sample('two')], now), native);
  assert.equal(quotaEvidence(selectQuotaObservation(native, [sample('one')], now))?.source, 'omp');
});

test('OpenCode 1.19.6 uses separate reasoning, cache, Go provider credentials and whole percentages', () => {
  const event = extractSessionObservation('opencode', { id: 'call', timestamp, role: 'assistant', providerID: 'opencode-go',
    modelID: 'fixture', tokens: { input: 100, output: 30, reasoning: 20, cache: { read: 200, write: 50 }, total: 400 } }, { sessionId: 'fixture' });
  assert.equal(event?.tokens, 400);
  assert.equal(event?.billing.service, 'opencode');
  const entry = { type: 'api', key: 'synthetic-go-credential' };
  assert.deepEqual(parseOpenCodeCredentials({ 'opencode-go': entry }), { token: entry.key });
  assert.equal(parseOpenCodeCredentials({ opencode: entry }), null);
  assert.equal(parseOpenCodeCredentials({ 'opencode-go': { ...entry, type: 'oauth' } }), null);
  const usage = mapOpenCodeUsage({ usage: { rolling: { status: 'ok', percent: 1, resetsAt: timestamp },
    weekly: { status: 'rate-limited', percent: 100 }, monthly: { status: 'ok', percent: 0 } } });
  assert.deepEqual(usage.limits.map(w => w.usedPercent), [1, 100, 0]);
  assert.equal(usage.limits[0]?.resetsAt, now);
  assert.equal(usage.limits[2]?.durationSeconds, null);
});

test('Grok 1.0.106 ACP billing preserves the tier, weekly window and legacy Cent values', () => {
  const currentPeriod = { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-12-05T00:00:00Z', end: timestamp };
  const result = mapGrokBilling({ subscription_tier: 'SuperGrok', config: { currentPeriod, creditUsagePercent: 27.5 } });
  assert.equal(result.planLabel, 'SuperGrok');
  assert.deepEqual(result.limits.map(w => [w.usedPercent, w.resetsAt, w.periodSeconds]), [[27.5, now, 604800]]);
  const legacy = (used: unknown) => mapGrokBilling({ config: { billingPeriodEnd: timestamp, monthlyLimit: { val: 2000 }, used } });
  assert.equal(legacy({ val: 850 }).limits[0]?.usedPercent, 42.5);
  assert.equal(legacy({}).limits[0]?.usedPercent, 0);
  assert.equal(legacy({ val: 'bad' }).limits.length, 0);
  assert.equal(mapGrokBilling({ config: { currentPeriod } }).limits.length, 0);
});

test('Grok scoped OAuth remains stable across refreshes but separates users and teams', () => {
  const scope = 'https://issuer.example::fixture';
  const entry = { auth_mode: 'oidc', user_id: 'one', oidc_issuer: 'https://issuer.example', oidc_client_id: 'fixture', team_id: 'team' };
  const key = (extra: object) => grokCredentialKey(JSON.stringify({ [scope]: { ...entry, ...extra } }));
  assert.equal(key({ key: 'before' }), key({ key: 'after' }));
  assert.notEqual(key({}), key({ user_id: 'two' }));
  assert.notEqual(key({}), key({ team_id: 'team-2' }));
  const multi = (key: string) => grokCredentialKey(JSON.stringify({ [scope]: entry, other: { key } }));
  assert.notEqual(multi('before'), multi('after'));
});

test('OpenCode CLI reads the XDG Go entry and isolates failures by credential', async t => {
  const home = await mkdtemp(join(tmpdir(), 'quotern-go-'));
  const env = { ...process.env };
  t.after(async () => {
    for (const key of ['XDG_DATA_HOME', 'OPENCODE_HOME', 'OPENCODE_BASE_URL']) {
      if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
    }
    await rm(home, { recursive: true, force: true });
  });
  process.env.XDG_DATA_HOME = home;
  delete process.env.OPENCODE_HOME;
  delete process.env.OPENCODE_BASE_URL;
  await mkdir(join(home, 'opencode'));
  const writeAuth = (key: string) => writeFile(join(home, 'opencode', 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key } }));
  let status = 200;
  let duringRequest: (() => Promise<void>) | undefined;
  const requests: [string, RequestRedirect | undefined][] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push([url, init.redirect]);
    await duringRequest?.();
    return Response.json({ usage: { weekly: { percent: 35 } } }, { status });
  });
  await writeAuth('synthetic-first-account');
  assert.equal((await readOpenCodeSubscription()).status, 'ready');
  assert.deepEqual(requests, [['https://opencode.ai/inference/go/v1/usage', 'error']]);
  status = 503;
  assert.equal((await readOpenCodeSubscription({ forceRefresh: true })).stale, true);
  await writeAuth('synthetic-second-account');
  assert.deepEqual((await readOpenCodeSubscription()).limits, []);
  status = 403;
  assert.equal((await readOpenCodeSubscription({ forceRefresh: true })).status, 'access-denied');
  status = 401;
  assert.equal((await readOpenCodeSubscription({ forceRefresh: true })).status, 'expired');
  status = 200;
  duringRequest = () => writeAuth('synthetic-third-account');
  const changed = await readOpenCodeSubscription({ forceRefresh: true });
  assert.equal(changed.status, 'temporarily-unavailable');
  assert.deepEqual(changed.limits, []);
  duringRequest = () => rm(join(home, 'opencode', 'auth.json'));
  const signedOut = await readOpenCodeSubscription({ forceRefresh: true });
  assert.equal(signedOut.status, 'not-signed-in');
  assert.deepEqual(signedOut.limits, []);
});

test('Pi and OMP preserve provider totals above visible usage and bound an invalid reasoning split', () => {
  for (const source of ['pi', 'omp']) {
    const event = extractSessionObservation(source, { id: 'sample', timestamp, type: 'message',
      message: { role: 'assistant', usage: { input: 10, output: 5, reasoningTokens: 9, totalTokens: 24 } },
    }, { sessionId: 'fixture' });
    assert.equal(event?.tokens, 24);
    assert.equal(event?.tokenParts?.output_tokens, 0);
    assert.equal(event?.tokenParts?.reasoning_output_tokens, 5);
  }
});
