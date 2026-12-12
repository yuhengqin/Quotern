import test from 'node:test';
import assert from 'node:assert/strict';
import { extractSessionObservation, aggregateSessionActivity, prepareSessionObservations, type ObservationContext, type SessionObservation } from '../src/session-observation.js';
import { createHash } from 'node:crypto';
import { accountReference } from '../src/account-reference.js';

test('Codex keeps cumulative clocks per model without turning an initial delta into a request', () => {
  const context: ObservationContext = { sessionId: 'file' };
  const read = (event: Record<string, unknown>) => extractSessionObservation('codex', event, context);
  const total = (n: number, extra: object = {}, timestamp = '2026-10-16T04:00:00Z') =>
    read({ type: 'event_msg', timestamp, payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: n, total_tokens: n, unrelated: 'never-persist' }, ...extra,
    } } });
  const account = 'a'.repeat(140);
  read({ type: 'session_meta', payload: { id: 's', creator_account_id: account } });
  read({ type: 'thread_settings_applied', thread_settings: { model: 'a' } });
  assert.equal(total(10, {}, 'bad-clock'), null);
  const first = total(50)!;
  assert.equal(first.tokens, 50);
  assert.equal(first.requestKnown, false);
  assert.equal(first.pricingFact?.requestInputTokens, undefined);
  assert.equal(first.billing.accountRef, accountReference('openai', account));
  assert.equal(first.pricingFact?.id, createHash('sha256').update('s:event:2').digest('hex'));
  assert.equal(total(50)!.tokens, 0);
  const override = total(60, { model: '__proto__' })!;
  assert.equal(override.model, '__proto__');
  assert.equal(override.tokens, 60);
  const next = total(90)!;
  assert.equal(next.model, 'a');
  assert.equal(next.tokens, 40);
  assert.equal(total(100, { model: '__proto__' })!.tokens, 40);
  read({ type: 'world_state', payload: { state: { model: 'b' } } });
  assert.equal(total(100)!.tokens, 100);
  assert.doesNotMatch(JSON.stringify(context), /never-persist|aaaaa/);
});

test('Codex keeps two distinct calls at the same clock across an empty notification', () => {
  const context: ObservationContext = { sessionId: 'file' };
  extractSessionObservation('codex', { type: 'session_meta', payload: { id: 's' } }, context);
  const count = (info: object) => extractSessionObservation('codex', { type: 'event_msg', timestamp: '2026-10-16T04:00:00Z',
    payload: { msg: { type: 'token_count', info } } }, context);
  const info = { last_token_usage: { input_tokens: 10, output_tokens: 5 } };
  const a = count(info)!;
  assert.equal(count({}), null);
  const b = count(info)!;
  assert.equal(b.pricingFact?.id, createHash('sha256').update('s:event:3').digest('hex'));
  assert.equal(prepareSessionObservations([a, b, a]).events.length, 2);
});

test('Claude keeps the first timestamp and disjoint maxima across a late partial stream', () => {
  const context: ObservationContext = { sessionId: 's' };
  const part = (minute: number, usage: object) => extractSessionObservation('claude', {
    type: 'assistant', timestamp: new Date(Date.UTC(2026, 9, 16, 10, minute)).toISOString(), sessionId: 's', requestId: 'rid',
    message: { id: 'm', model: 'claude-sonnet-4', usage },
  }, context)!;
  const initial = part(29, { input_tokens: 100, output_tokens: 2, speed: 'fast' });
  const latest = part(30, { input_tokens: 98, output_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: 5 } });
  const partial = part(31, { input_tokens: 90, output_tokens: 1 });
  const original = JSON.stringify([initial, latest, partial]);
  const [merged] = prepareSessionObservations([initial, latest, partial]).events;
  assert.equal(merged?.tokens, 115);
  assert.equal(merged?.timestamp, initial.timestamp);
  assert.equal(merged?.pricingFact?.serviceTier, 'fast');
  assert.equal(merged?.pricingFact?.cacheWrite1hTokens, 5);
  assert.equal(merged?.pricingFact?.requestInputTokens, 105);
  assert.equal(merged?.context?.usedTokens, 105);
  assert.equal(merged?.context?.observedAt, partial.timestamp);
  assert.equal(JSON.stringify([initial, latest, partial]), original);
  const [replayed] = prepareSessionObservations([initial, latest, partial, initial]).events;
  assert.equal(replayed?.context?.observedAt, partial.timestamp, 'a replay cannot backdate the context sample');
});

test('Claude identities with a shared long prefix still name different requests in one session', () => {
  const prefix = 'a'.repeat(128);
  const context: ObservationContext = { sessionId: 'file' };
  const rows = ['one', 'two'].map(id => extractSessionObservation('claude', {
    type: 'assistant', sessionId: prefix + '-session', timestamp: '2026-10-16T04:00:00Z',
    message: { id: prefix + id, model: 'claude-sonnet-4', usage: { input_tokens: 15 } },
  }, context)!);
  assert.equal(prepareSessionObservations(rows).events.length, 2);
  assert.equal(rows[0]?.sessionId, prefix + '-session');
});

test('Codex preserves recorded call usage, de-duplicates cumulative snapshots and records capacity', () => {
  const context: ObservationContext = { sessionId: 'a' };
  extractSessionObservation('codex', { type: 'session_meta', payload: { id: 'a', model_provider: 'openai', context_window: { window_id: 'uuid' } } }, context);
  const event = (total: number) => ({ timestamp: '2026-10-16T04:00:00Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: total, output_tokens: 2, total_tokens: total + 2 }, last_token_usage: { input_tokens: 30, output_tokens: 2 }, model_context_window: 100 } } });
  const first = extractSessionObservation('codex', event(50), context)!;
  const duplicate = extractSessionObservation('codex', event(50), context)!;
  const next = extractSessionObservation('codex', event(60), context)!;
  assert.equal(first.tokens, 32); assert.equal(duplicate.tokens, 0); assert.equal(next.tokens, 32);
  assert.equal(first.context?.usedTokens, 32); assert.equal(first.context?.limitTokens, 100);
  assert.equal(first.billing.mode, 'unknown'); assert.equal(first.billing.service, 'openai');
});

test('billing aggregates each event rather than the last service in a session', () => {
  const context: ObservationContext = { sessionId: 'a' };
  const events = ['', 'anthropic', 'openai'].map((provider, i) => extractSessionObservation('pi', { type: 'message', id: String(i), timestamp: `2026-10-16T04:00:0${i}Z`, message: { role: 'assistant', provider, usage: { input: [100, 20, 30][i] } } }, context)!);
  const snapshot = aggregateSessionActivity(events, [], { totalTokens: 150 });
  assert.deepEqual(Object.fromEntries(snapshot.billing.map(row => [row.service, row.tokens])), { unknown: 100, anthropic: 20, openai: 30 });
  assert.equal(snapshot.sessions[0]?.billing.service, 'mixed');
});

test('recorded call cost and another estimated call cost are combined honestly', () => {
  const context: ObservationContext = { sessionId: 'a' };
  const a = extractSessionObservation('pi', { type: 'message', id: 'a', timestamp: '2026-10-16T04:00:00Z', message: { role: 'assistant', usage: { input: 10, cost: { total: 1 } } } }, context)!;
  const b = { ...a, id: 'b', costUsd: 2, costKind: 'estimated' as const };
  const result = aggregateSessionActivity([a, b], [], { totalTokens: 20 });
  assert.equal(result.sessions[0]?.costUsd, 3); assert.equal(result.sessions[0]?.costKind, 'mixed');
});

test('Codex cache-write aliases are disjoint from gross input', () => {
  for (const mode of ['last_token_usage', 'total_token_usage']) {
    const context: ObservationContext = { sessionId: 'a' };
    const usage = { input_tokens: 50, cache_read_input_tokens: 10, cache_write_input_tokens: 7, output_tokens: 10 };
    if (mode === 'total_token_usage') extractSessionObservation('codex', { type: 'event_msg', timestamp: '2026-10-16T03:00:00Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 0, output_tokens: 0 } } } }, context);
    const e = extractSessionObservation('codex', { type: 'event_msg', timestamp: '2026-10-16T04:00:00Z', payload: { type: 'token_count', info: { [mode]: usage } } }, context)!;
    assert.equal(e.tokens, 60);
  }
});

test('Codex fork replay ignores changed clocks, preserving later real repeat calls', () => {
  const parent: ObservationContext = { sessionId: 'p' }, child: ObservationContext = { sessionId: 'c', parentId: 'p' };
  const event = (stamp: string, input: number) => ({ type: 'event_msg', timestamp: stamp, payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, output_tokens: 10 } } } });
  const a = extractSessionObservation('codex', event('2026-10-15T04:00:00Z', 50), parent)!;
  const replayEvent = event('2026-10-16T04:00:00Z', 50);
  const replay = extractSessionObservation('codex', { ...replayEvent, payload: { ...replayEvent.payload, info: { ...replayEvent.payload.info, model_context_window: 200 } } }, child)!;
  const b = extractSessionObservation('codex', event('2026-10-16T04:01:00Z', 20), child)!;
  const repeat = extractSessionObservation('codex', event('2026-10-16T04:02:00Z', 50), child)!;
  const result = aggregateSessionActivity([a, replay, b, repeat], [], { fromDate: '2026-10-16', toDate: '2026-10-16', totalTokens: 90 });
  assert.equal(result.attributedTokens, 90); assert.equal(result.sessions[0]?.tokens, 90);
  assert.deepEqual(result.billing[0].sessionRefs, [{ source: 'codex', sessionId: 'c' }]);
});

test('partial account metadata does not invent multiple billing services', () => {
  const context: ObservationContext = { sessionId: 'a' };
  extractSessionObservation('codex', { type: 'session_meta', payload: { id: 'a', model_provider: 'openai', creator_account_id: 'fixture-account' } }, context);
  extractSessionObservation('codex', { type: 'session_meta', payload: { id: 'a' } }, context);
  const event = extractSessionObservation('codex', { type: 'event_msg', timestamp: '2026-10-16T04:00:00Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 20 } } } }, context)!;
  assert.equal(event.billing.service, 'openai'); assert.ok(event.billing.accountRef);
  const withoutAccount = { ...event, id: 'b', billing: { ...event.billing, accountRef: null } };
  const result = aggregateSessionActivity([event, withoutAccount], [], { totalTokens: 40 });
  assert.equal(result.sessions[0]?.billing.service, 'openai'); assert.equal(result.sessions[0]?.billing.accountRef, null);
});

test('Claude compaction replaces old context without inventing capacity', () => {
  const context: ObservationContext = { sessionId: 'a' };
  const first = extractSessionObservation('claude', { type: 'assistant', sessionId: 'a', timestamp: '2026-10-16T04:00:00Z', message: { id: 'm', model: 'custom', usage: { input_tokens: 20, cache_read_input_tokens: 50, output_tokens: 5 } } }, context)!;
  const compacted = extractSessionObservation('claude', { type: 'system', subtype: 'compact_boundary', timestamp: '2026-10-16T04:01:00Z', compactMetadata: { postTokens: 12 } }, context)!;
  assert.equal(first.context?.usedTokens, 70); assert.equal(first.context?.limitTokens, null);
  assert.equal(compacted.context?.usedTokens, 12); assert.equal(compacted.context?.kind, 'post-compaction');
  assert.equal(first.billing.service, 'unknown');
});

test('compaction without postTokens clears the previous size instead of retaining it', () => {
  const context: ObservationContext = { sessionId: 'a' };
  const a = extractSessionObservation('claude', { type: 'assistant', timestamp: '2026-10-16T04:00:00Z', message: { id: 'm', usage: { input_tokens: 200 } } }, context)!;
  const b = extractSessionObservation('claude', { type: 'system', subtype: 'compact_boundary', timestamp: '2026-10-16T04:01:00Z', compactMetadata: {} }, context)!;
  assert.ok(b); assert.equal(b.context?.usedTokens, null);
  assert.equal(aggregateSessionActivity([a, b], [], { totalTokens: 200 }).sessions[0]?.context?.kind, 'post-compaction');
});

test('stream snapshots replace one call and unattributed tokens remain visible', () => {
  const context: ObservationContext = { sessionId: 'a' };
  const row = (tokens: number) => extractSessionObservation('pi', { type: 'message', id: 'm', timestamp: '2026-10-16T04:00:00Z', message: { role: 'assistant', model: 'unknown', provider: 'anthropic', usage: { input: tokens, output: 0 } } }, context)!;
  const result = aggregateSessionActivity([row(10), row(20)], [], { fromDate: '2026-10-16', toDate: '2026-10-16', totalTokens: 40 });
  assert.equal(result.sessions[0]?.tokens, 20); assert.equal(result.otherTokens, 20);
  assert.equal(result.sessions[0]?.sharePercent, 50); assert.equal(result.sessions[0]?.billing.mode, 'unknown');
});

test('invalid and future timestamps are excluded; quota share is never claimed', () => {
  const context: ObservationContext = { sessionId: 'a' };
  assert.equal(extractSessionObservation('pi', { type: 'message', message: { role: 'assistant', usage: { input: -1 } } }, context), null);
  const event = extractSessionObservation('pi', { type: 'message', id: 'x', timestamp: '2026-10-17T04:00:00Z', message: { role: 'assistant', usage: { input: 10 } } }, context)!;
  const result = aggregateSessionActivity([event], [], { fromDate: '2026-10-16', toDate: '2026-10-16', totalTokens: 0 });
  assert.equal(result.sessions.length, 0);
});

test('Codex billing uses recorded auth and plan evidence without guessing from missing limits', () => {
  const read = (auth: string, rateLimits?: unknown, provider = 'openai') => {
    const context: ObservationContext = { sessionId: 'billing' };
    extractSessionObservation('codex', { type: 'session_meta', payload: { model_provider: provider } }, context);
    extractSessionObservation('codex', { type: 'turn_context', payload: { auth_mode: auth } }, context);
    return extractSessionObservation('codex', { type: 'event_msg', timestamp: '2026-10-16T04:00:00Z', payload: { type: 'token_count', rate_limits: rateLimits, info: { last_token_usage: { input_tokens: 12 } } } }, context)!.billing.mode;
  };
  assert.equal(read('chatgpt'), 'subscription');
  assert.equal(read('', { plan_type: 'pro' }), 'subscription');
  assert.equal(read('', { plan_type: 'prolite' }), 'subscription');
  assert.equal(read('', { plan_type: 'api_key' }), 'api');
  assert.equal(read('api_key', { plan_type: 'pro' }), 'api');
  assert.equal(read('', { primary: { used_percent: 20 } }), 'unknown');
  assert.equal(read('', { plan_type: 'future-plan' }), 'unknown');
  assert.equal(read('', { plan_type: 'pro' }, 'custom-proxy'), 'unknown');
  assert.equal(read(''), 'unknown');
});

test('attribution links the contributing sessions per service, mode and account across agents', () => {
  const base = extractSessionObservation('pi', { type: 'message', id: 'a', timestamp: '2026-10-16T04:00:00Z', message: { role: 'assistant', provider: 'openai', usage: { input: 10 } } }, { sessionId: 'shared' })!;
  const events: SessionObservation[] = [
    { ...base, billing: { ...base.billing, mode: 'subscription', accountRef: 'account-a' } },
    { ...base, id: 'b', billing: { ...base.billing, mode: 'subscription', accountRef: 'account-a' } },
    { ...base, id: 'c', billing: { ...base.billing, mode: 'api', accountRef: 'account-a' } },
    { ...base, id: 'd', billing: { ...base.billing, mode: 'subscription', accountRef: 'account-b' } },
    { ...base, id: 'e', source: 'omp', billing: { ...base.billing, mode: 'subscription', accountRef: 'account-a' } },
  ];
  const result = aggregateSessionActivity(events, [], { totalTokens: 50 });
  const linked = result.billing;
  assert.equal(linked.length, 3);
  assert.deepEqual(linked.find(row => row.mode === 'subscription' && row.accountRef === 'account-a')?.sessionRefs, [{ source: 'pi', sessionId: 'shared' }, { source: 'omp', sessionId: 'shared' }]);
  for (const row of linked.filter(row => row.mode === 'api' || row.accountRef === 'account-b')) assert.deepEqual(row.sessionRefs, [{ source: 'pi', sessionId: 'shared' }]);
});

test('unknown attribution links real observations but never invents sessions for the summary remainder', () => {
  const event = extractSessionObservation('pi', { type: 'message', id: 'a', timestamp: '2026-10-16T04:00:00Z', message: { role: 'assistant', usage: { input: 10 } } }, { sessionId: 'known-session' })!;
  const result = aggregateSessionActivity([event], [], { totalTokens: 30 });
  assert.equal(result.otherTokens, 20);
  assert.equal(result.billing[0].tokens, 30);
  assert.deepEqual(result.billing[0].sessionRefs, [{ source: 'pi', sessionId: 'known-session' }]);
  assert.deepEqual(aggregateSessionActivity([], [], { totalTokens: 30 }).billing[0].sessionRefs, []);
});

test('attribution links session total costs including recorded zero without duplicating call estimates', () => {
  const call = extractSessionObservation('pi', { type: 'message', id: 'call', timestamp: '2026-10-16T04:00:00Z', message: { role: 'assistant', provider: 'openai', usage: { input: 10, cost: { total: 2 } } } }, { sessionId: 'a' })!;
  for (const costUsd of [0, 3]) {
    const total: SessionObservation = { ...call, id: 'total', tokens: 0, usageKnown: false, costScope: 'session-total', costUsd, billing: { service: 'unknown', mode: 'unknown', accountRef: null, evidence: 'unknown' } };
    const result = aggregateSessionActivity([call, total], [], { totalTokens: 10 });
    assert.equal(result.billing.find(row => row.service === 'openai')?.costUsd, null);
    const costRow = result.billing.find(row => row.service === 'unknown')!;
    assert.equal(costRow.costUsd, costUsd);
    assert.deepEqual(costRow.sessionRefs, [{ source: 'pi', sessionId: 'a' }]);
  }
});

test('Codex cumulative fork events keep distinct clocks and ignore JSON property order', () => {
  const parent: ObservationContext = { sessionId: 'parent' };
  const child: ObservationContext = { sessionId: 'child', parentId: 'parent' };
  const event = (minute: number, n: number, total: number, context: ObservationContext, reversed = false) =>
    extractSessionObservation('codex', { type: 'event_msg', timestamp: new Date(Date.UTC(2026, 9, 12, 8, minute)).toISOString(),
      payload: { type: 'token_count', info: {
        total_token_usage: { input_tokens: total, total_tokens: total },
        last_token_usage: reversed ? { total_tokens: n, input_tokens: n } : { input_tokens: n, total_tokens: n },
      } } }, context)!;
  const result = aggregateSessionActivity([
    event(1, 60, 60, parent), event(2, 10, 70, parent), event(1, 60, 60, child, true), event(3, 10, 70, child),
  ], [], { totalTokens: 80 });
  assert.equal(result.attributedTokens, 80);
  assert.equal(result.sessions.find(s => s.sessionId === 'child')?.tokens, 10);
});
