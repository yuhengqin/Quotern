import assert from 'node:assert/strict';
import test from 'node:test';
import { readAntigravitySubscription } from '../src/quota/readers/antigravity-subscription.js';
import { quotaEvidence } from '../src/quota/readers/quota-identity.js';
import { observationsFromOMPRows } from '../src/quota/readers/quota-observations.js';
import { mapAntigravityQuotaSummary } from '../src/quota/shared/antigravity-subscription.js';
import { normalizeQuotaSnapshot } from '../src/quota/shared/quota-analysis.js';
import { groupAntigravityWindows, primaryQuotaWindow, quotaForecasts, quotaTrendWindows } from '../src/quota/shared/quota-presentation.js';

const server = { baseUrl: 'http://127.0.0.1:45678', csrfToken: 'fixture' };
const status = { userStatus: {
  email: 'test@example.test', planStatus: { planInfo: { planName: 'Pro' } },
  cascadeModelConfigData: { clientModelConfigs: [
    { label: 'Gemini Hydrogen (High)', quotaInfo: { remainingFraction: 0.98 } },
    { label: 'Orchestrator (Neon)', quotaInfo: { remainingFraction: 0.98 } },
  ] },
} };
const groups = [
  { displayName: 'Gemini Models', buckets: [
    { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.5162658, resetTime: '2027-01-03T19:00:00Z' },
    { bucketId: 'gemini-5h', window: '5h', remainingFraction: 1, resetTime: '2027-01-01T05:00:00Z' },
  ] },
  { displayName: 'Claude and GPT models', buckets: [
    { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.56, resetTime: '2027-01-07T17:00:00Z' },
    { bucketId: '3p-5h', window: '5h', remainingFraction: 0.21, resetTime: '2027-01-01T04:58:00Z' },
  ] },
];

function read(fetch: typeof globalThis.fetch) {
  return readAntigravitySubscription({ findLocalLanguageServer: async () => server, fetch });
}

test('Antigravity 在两次账号核验之间读取分组摘要，模型变体不参与额度计算', async () => {
  const calls: string[] = [];
  const result = await read(async (input, init) => {
    const method = String(input).split('/').at(-1)!;
    calls.push(method);
    if (method === 'GetUserStatus') return Response.json(status);
    assert.deepEqual(JSON.parse(String(init?.body)), { request: {} });
    assert.equal(new Headers(init?.headers).get('X-Codeium-Csrf-Token'), server.csrfToken);
    assert.equal(init?.redirect, 'error');
    return Response.json({ response: { groups } });
  });
  assert.deepEqual(calls, ['GetUserStatus', 'RetrieveUserQuotaSummary', 'GetUserStatus']);
  assert.equal(result.status, 'ready');
  assert.equal(result.planLabel, 'Pro');
  assert.equal(quotaEvidence(result)?.identityVerified, true);
  const provider = normalizeQuotaSnapshot('antigravity', 'Antigravity', result);
  const start = Date.parse('2027-01-01T00:00:00Z') / 1000;
  assert.deepEqual(provider.windows.map(w => [w.id, w.groupLabel, w.label, w.periodSeconds, Math.round(100 - w.usedPercent), w.resetsAt]), [
    ['gemini-weekly', 'Gemini Models', '7d', 604800, 52, start + 67 * 3600],
    ['gemini-5h', 'Gemini Models', '5h', 18000, 100, null],
    ['3p-weekly', 'Claude and GPT models', '7d', 604800, 56, start + 161 * 3600],
    ['3p-5h', 'Claude and GPT models', '5h', 18000, 21, start + 298 * 60],
  ]);
  assert.equal(primaryQuotaWindow(provider, undefined, start)?.id, '3p-5h');
  assert.deepEqual([...quotaTrendWindows('antigravity', provider.windows)], ['gemini-5h', '3p-5h']);
  const order = (preferred?: typeof provider.windows[number]) => groupAntigravityWindows(provider.windows, preferred).map(group => group.map(w => w.id));
  assert.deepEqual(order(), [['gemini-weekly', 'gemini-5h'], ['3p-weekly', '3p-5h']]);
  assert.deepEqual(order(provider.windows[3]), [['3p-5h', '3p-weekly'], ['gemini-weekly', 'gemini-5h']]);
  const forecast = { etaAt: start + 3600, paceBasis: 'uniform' as const, paceDifference: null, trend: [] };
  assert.deepEqual([...quotaForecasts('antigravity', provider.windows, { 'gemini-weekly': forecast, '3p-weekly': forecast }, start).keys()], ['3p-weekly']);
});

test('部分摘要保留耗尽窗口，过滤非法比例，不推测缺失的重置时间', () => {
  const limits = mapAntigravityQuotaSummary({ buckets: [
    { bucketId: '3p-5h', remainingFraction: 0, resetTime: 'invalid' },
    { bucketId: '3p-5h', remainingFraction: 0.98 },
    { bucketId: '3p-weekly', remainingFraction: 1.1 },
    { bucketId: 'gemini-weekly', remainingFraction: null },
    { bucketId: 'gemini-5h', window: 'weekly', remainingFraction: 0.1 },
    { bucketId: 'gemini-5h', remainingFraction: 0.999 },
    { bucketId: 'unknown', window: 'weekly', remainingFraction: 0 },
  ] });
  assert.deepEqual(limits.map(w => [w.id, w.groupLabel, Math.round(w.usedPercent), w.resetsAt]), [
    ['3p-5h', 'Claude and GPT models', 100, null], ['gemini-5h', 'Gemini Models', 0, null],
  ]);
  assert.ok(limits[1].usedPercent > 0);
});

test('OMP 额度记录沿用相同的分组、周期和满额重置规则', () => {
  const at = 1_800_000_000;
  const [observation] = observationsFromOMPRows(groups.flatMap(g => g.buckets.map(bucket => ({
    provider: 'google-antigravity', account_id: 'fixture', recorded_at: at * 1000, limit_id: bucket.bucketId,
    used_fraction: 1 - bucket.remainingFraction, resets_at: Date.parse(bucket.resetTime),
  }))), at);
  const fields = ({ id, label, groupLabel, durationSeconds, resetsAt }: typeof observation.snapshot.windows[number]) => [id, label, groupLabel, durationSeconds, resetsAt];
  assert.deepEqual(observation.snapshot.windows.map(fields), mapAntigravityQuotaSummary({ groups }).map(fields));
});

test('摘要缺失或请求失败时不以模型剩余比例代替额度', async () => {
  for (const [code, expected] of [[200, 'temporarily-unavailable'], [403, 'access-denied'], [429, 'temporarily-unavailable'], [501, 'temporarily-unavailable']] as const) {
    const result = await read(async url => String(url).endsWith('/GetUserStatus')
      ? Response.json(status) : Response.json({ response: { groups: [] } }, { status: code }));
    assert.equal(result.status, expected);
    assert.deepEqual(result.limits, []);
  }
});

test('本地登录状态为空时不继续读取额度', async () => {
  for (const value of [{}, { userStatus: null }, { userStatus: {} }]) {
    const calls: string[] = [];
    const result = await read(async url => {
      calls.push(String(url));
      return Response.json(String(url).endsWith('/GetUserStatus') ? value : { response: { groups } });
    });
    assert.equal(calls.length, 1);
    assert.equal(result.status, 'temporarily-unavailable');
    assert.deepEqual(result.limits, []);
  }
});

test('无法确认账号时只展示两次一致的额度，不建立已验证身份', async () => {
  for (const changed of [false, true]) {
    let reads = 0;
    const result = await read(async url => {
      if (String(url).endsWith('/GetUserStatus')) return Response.json({ userStatus: { planStatus: status.userStatus.planStatus } });
      const summary = structuredClone(groups);
      if (++reads === 2 && changed) summary[0].buckets[0].remainingFraction = 0.1;
      return Response.json({ response: { groups: summary } });
    });
    assert.equal(reads, 2);
    assert.equal(result.status, changed ? 'temporarily-unavailable' : 'ready');
    assert.equal(result.limits.length, changed ? 0 : 4);
    assert.ok(!quotaEvidence(result)?.identityVerified);
  }
});
