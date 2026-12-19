import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { QuotaProviderState } from 'quotern-core/quota/shared/quota';
import { normalizeQuotaSnapshot } from 'quotern-core/quota/shared/quota-analysis';
import { primaryQuotaIds, quotaCards } from './quota-home.ts';

function card(id: string, status: string, patch: Partial<QuotaProviderState> = {}): QuotaProviderState {
  return { ...normalizeQuotaSnapshot(id, id, { status }), ...patch };
}

test('the availability of a method, probe, status page or login prompt is not usage', () => {
  const rows = [
    card('copilot', 'not-installed', { access: { method: 'official-cli', connected: false }, queriedAt: 10 }),
    card('gemini', 'not-signed-in', { access: { method: 'local-session', connected: false } }),
    card('deepseek', 'authorization-required', { access: { method: 'api-key', connected: false } }),
    card('cursor', 'unavailable', { refreshing: true, fetchedAt: 5 }),
    card('kimi', 'not-signed-in'),
  ];
  assert.deepEqual([...primaryQuotaIds(rows, new Set())], []);
  assert.deepEqual(quotaCards(rows), rows);
});

test('configured, exhausted and unsupported accounts stay on the home page', () => {
  const rows = [
    card('claude', 'custom-provider'), card('codex', 'unsupported-account'),
    card('codex@work', 'not-installed', { profileLabel: 'Work' }),
    card('kimi', 'temporarily-unavailable', { access: { method: 'api-key', connected: true } }),
    card('antigravity', 'ready'), card('cursor', 'expired'), card('muse', 'unsupported-plan'),
    card('gemini', 'access-denied'), card('qoder', 'temporarily-unavailable', { hasAccount: true }),
    card('credits', 'unavailable', { resetCredits: 0 }),
    card('balance', 'temporarily-unavailable', { details: [{id:'value', label:'Balance', text:'0', resetsAt:null}] }),
  ];
  assert.deepEqual([...primaryQuotaIds(rows, new Set())], rows.map(p => p.id));
});

test('only the affected row stays through failures; disconnect, removal and uninstall clear relevance', () => {
  const active = primaryQuotaIds([card('a', 'ready'), card('b', 'ready'), card('c', 'ready'), card('d', 'ready')], new Set());
  const next = [card('a', 'temporarily-unavailable'), card('b', 'not-signed-in'), card('c', 'not-installed'),
    card('d', 'authorization-required'), card('a@other', 'temporarily-unavailable')];
  const kept = primaryQuotaIds(next, active);
  assert.deepEqual([...kept], ['a', 'b']);
  assert.deepEqual([...primaryQuotaIds([], kept)], []);
  assert.deepEqual(next[0].windows, []);
});

test('verified duplicate allowances collapse, failed profiles and unconnected channels remain reachable', () => {
  const proof = { source: 'native', observer: 'test', observedAt: 10, identityVerified: true, accountRef: 'fixture' } as const;
  const a = card('codex', 'ready', { resetCredits: 0, provenance: proof, fetchedAt: 10 });
  const b = { ...a, id: 'codex@work', providerId: 'codex', fetchedAt: 20 };
  const c = card('codex@other', 'unavailable', { providerId:'codex', provenance: proof, profileLabel: 'Other' });
  assert.deepEqual(quotaCards([a, b, c, card('kimi','authorization-required')]).map(row => row.id), ['codex@work', 'codex@other', 'kimi']);
});
