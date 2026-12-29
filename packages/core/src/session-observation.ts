import { replayKey, inheritedPrefix, releaseReplayKey } from './parsers/codex-replay.js';
import { codexEventKey, codexTokenParts, codexUsageSnapshot, normalizeCacheWriteAlias, pickCodexDelta, type TokenUsage } from './parsers/codex-usage.js';
import { modelFromRolloutEvent, readModel } from './parsers/rollout-model.js';
import { createHash } from 'node:crypto';
import { computeRowCost, computeTokens, isModelPriced, explainRowCost, getModelPricingRates } from './pricing/index.js';
import type { SessionUsageRow } from './server/state.js';
import { claudeMessageDedupKey, claudeRequestPricingFact, claudeSnapshot, claudeStreamModel, normalizeClaudeUsage } from './parsers/claude.js';
import { serviceTierFromEvent, TOKEN_FIELDS, type RequestPricingFact, type TokenParts, type TokenCostItem } from './pricing/request-pricing.js';
import { localDateAndHour } from './timezone.js';
import type { SessionMessage, SessionMetricOptions } from './session-metrics.js';
import { accountReference, usageSessionReference } from './account-reference.js';
import { toUtcHalfHourStart } from './queue/keys.js';
import { inTimeBounds } from './usage-window.js';
import { extractAdditionalObservations } from './session-extra-observation.js';
import type { SessionInsights } from './session-insights.js';
import { decodeMuseUsage } from './parsers/muse.js';
import { normalizePiUsage } from './parsers/pi-usage.js';

export interface SessionBilling {
  service: string;
  mode: 'subscription' | 'api' | 'unknown';
  accountRef: string | null;
  accountLabel?: string;
  evidence: 'recorded' | 'unknown';
}
export interface SessionContextObservation {
  usedTokens: number | null;
  limitTokens: number | null;
  kind: 'recorded' | 'request-input' | 'post-compaction';
  observedAt: string;
}
export interface SessionObservation {
  /** Hashes only: ordinary notifications can cover a separately marked response. */
  codexCompactionId?: string;
  codexCoveredResponseId?: string;
  estimatedTokenParts?: TokenParts;
  costAssumption?: 'grok-80-20';
  seq?: number;
  cumulative?: boolean;
  tokenParts?: TokenParts;
  pricingFact?: RequestPricingFact;
  requestKnown?: boolean;
  costBasis?: 'request-facts';
  id: string;
  source: string;
  sessionId: string;
  timestamp: string;
  model: string;
  tokens: number;
  usageKnown: boolean;
  costUsd: number | null;
  costKind: 'recorded' | 'estimated' | 'unknown';
  costScope?: 'session-total';
  costIncomplete?: boolean;
  billing: SessionBilling;
  context?: SessionContextObservation;
  projectLabel?: string;
  profileId?: string;
  parentId?: string;
  /** Hash of a source record, allowing exact fork replays to be discarded. */
  replayKey?: string;
  /** Only retained when the same rollout has an offline pre-ordinal snapshot. */
  codexReleaseReplayKey?: string;
}
export interface ObservationContext {
  observationCodexBilling?: SessionBilling;
  observationCodexResponses?: {
    pending: Record<string, CodexResponseObservation>;
    markers: string[];
    latest?: CodexResponseObservation;
  };
  insightTurnId?: string;
  insightModel?: string;
  insightStart?: number;
  insightOutputAt?: number;
  insightTotalTokens?: number;
  insightBlocked?: boolean;
  observationTier?: RequestPricingFact['serviceTier'];
  sessionId: string;
  parentId?: string;
  projectLabel?: string;
  profileId?: string;
  observationModel?: string;
  observationProvider?: string;
  observationAccount?: string;
  observationAuth?: string;
  observationCodexTotals?: Record<string, TokenUsage>;
  observationCodexSnapshot?: string;
  observationCodexOrdinal?: number;
  observationCodexSessionRef?: string;
  observationCost?: number;
  observationLimit?: number;
}
interface CodexResponseObservation { id: string; event: SessionObservation; threadUsage?: TokenParts }
type Obj = Record<string, unknown>;
export function extractSessionObservations(source: string, record: Obj, context: ObservationContext, matchRelease = false): SessionObservation[] {
  if (source === 'muse') {
    const event = decodeMuseUsage(record);
    if (!event) return [];
    const { total_tokens: tokens, conversation_count: _requests, ...tokenParts } = event.tokens;
    const costUsd = isModelPriced(event.model, source) ? computeRowCost({ ...event.tokens, hour_start: event.timestamp, source, model: event.model, project: context.projectLabel ?? '' }) : null;
    return [{ id: event.id, source, sessionId: context.sessionId, timestamp: event.timestamp, model: event.model, tokens,
      usageKnown: true, tokenParts, requestKnown: true, costBasis: 'request-facts', costUsd, costKind: costUsd === null ? 'unknown' : 'estimated',
      billing: { service: 'unknown', mode: 'unknown', accountRef: null, evidence: 'unknown' }, ...(context.projectLabel ? { projectLabel: context.projectLabel } : {}) }];
  }
  const extra = extractAdditionalObservations(source, record, context);
  if (['grok','zcode','droid','copilot','dsh'].includes(source)) return extra;
  const event = extractSessionObservation(source, record, context);
  if (matchRelease && source === 'codex' && event?.replayKey && !event.codexCompactionId) {
    const payload = obj(record.payload);
    event.codexReleaseReplayKey = releaseReplayKey(obj(obj(payload.type === 'token_count' ? payload : payload.msg).info));
  }
  return event ? [event] : [];
}
const obj = (v: unknown): Obj => v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
const trimmed = (v: unknown): string => typeof v === 'string' ? v.trim() : '';
const text = (v: unknown): string => trimmed(v).slice(0, 120);
const count = (v: unknown): number => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
const positive = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const emptyBilling = (): SessionBilling => ({ service: 'unknown', mode: 'unknown', accountRef: null, evidence: 'unknown' });

function timestamp(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v < 1e12 ? v * 1000 : v : Date.parse(String(v));
  return Number.isFinite(n) && Math.abs(n) < 8.64e15 ? new Date(n).toISOString() : null;
}

/** Retain only numeric counters in the session cache. An absent field is not a measured zero. */
function observationUsage(value: Obj): TokenUsage | undefined {
  const usage: TokenUsage = {};
  for (const key of [...TOKEN_FIELDS, 'cache_read_input_tokens', 'cache_write_input_tokens', 'total_tokens'] as const) {
    if (Number.isFinite(value[key])) usage[key] = count(value[key]);
  }
  return Object.keys(usage).length ? normalizeCacheWriteAlias(usage) : undefined;
}
const sameCodexParts = (a: TokenParts | undefined, b: TokenParts) => !!a && TOKEN_FIELDS.every(field => a[field] === b[field]);

/** Response usage is independent of the ordinary cumulative clock. Unmarked records stay pending. */
function codexCompactionObservation(record: Obj, context: ObservationContext): SessionObservation | null {
  const payload = obj(record.payload);
  const rawId = record.type === 'compacted' ? payload.compaction_response_id : payload.response_id;
  if (typeof rawId !== 'string' || !rawId.trim()) return null;
  const id = createHash('sha256').update(rawId.trim()).digest('hex');
  const state = context.observationCodexResponses ??= { pending: {}, markers: [] };
  if (record.type === 'compacted') {
    if (!state.pending[id]) { if (!state.markers.includes(id)) state.markers.push(id); return null; }
  } else {
    const clock = timestamp(record.timestamp), parts = codexTokenParts(observationUsage(obj(payload.usage)) ?? {});
    if (!clock || !TOKEN_FIELDS.some(field => parts[field] > 0)) return null;
    // Reuse request pricing/billing projection with an isolated context. Neither
    // response usage nor thread_token_usage advances the ordinary baseline.
    const projected = extractSessionObservation('codex', { type: 'event_msg', timestamp: clock, payload: { type: 'token_count', info: {
      model: text(payload.model) || context.observationModel,
      last_token_usage: { input_tokens: parts.input_tokens + parts.cached_input_tokens, cached_input_tokens: parts.cached_input_tokens,
        cache_creation_input_tokens: parts.cache_creation_input_tokens, output_tokens: parts.output_tokens + parts.reasoning_output_tokens,
        reasoning_output_tokens: parts.reasoning_output_tokens },
    } } }, { ...context, observationCodexTotals: undefined, observationCodexSnapshot: undefined, observationCodexResponses: undefined });
    if (!projected) return null;
    const { context: _requestContext, ...event } = projected;
    const proof = context.observationCodexBilling;
    if (!context.observationAuth && event.billing.mode === 'unknown' && proof?.service === event.billing.service && proof.accountRef === event.billing.accountRef) event.billing = { ...proof };
    event.id = `codex-compaction:${id}`;
    event.codexCompactionId = id;
    event.replayKey = `codex-response:${id}`;
    if (event.pricingFact) event.pricingFact = { ...event.pricingFact, id, meterKind: 'compaction' };
    const threadUsage = observationUsage(obj(payload.thread_token_usage));
    state.pending[id] ??= { id, event, ...(threadUsage ? { threadUsage: codexTokenParts(threadUsage) } : {}) };
    state.latest = state.pending[id];
    if (!state.markers.includes(id)) return null;
  }
  const candidate = state.pending[id]!;
  delete state.pending[id];
  state.markers = state.markers.filter(marker => marker !== id);
  return candidate.event;
}

/** Provider/auth fields are evidence; model names and zero costs are not. */
function billing(provider: string, auth: string, account: string): SessionBilling {
  auth = auth.toLowerCase();
  const aliases: Record<string, string> = { 'openai-codex': 'openai', 'anthropic-oauth': 'anthropic', 'xai-oauth': 'xai', 'opencode-go': 'opencode' };
  const service = /^[a-z0-9][a-z0-9._-]{0,79}$/i.test(provider) ? aliases[provider] ?? provider : 'unknown';
  const mode = ['chatgpt', 'oauth', 'oauth_token', 'claude.ai', 'subscription'].includes(auth) ? 'subscription'
    : ['api', 'api_key', 'apikey'].includes(auth) ? 'api'
      : Object.hasOwn(aliases, provider) ? 'subscription' : 'unknown';
  return { service, mode, accountRef: account || null, evidence: service === 'unknown' && mode === 'unknown' ? 'unknown' : 'recorded' };
}

/** Whitelisted numerical metadata only. No message content or secrets survive. */
export function extractSessionObservation(source: string, record: Obj, context: ObservationContext): SessionObservation | null {
  const payload = obj(record.payload), body = obj(record.message);
  if (source === 'codex') context.observationTier = serviceTierFromEvent(record, context.observationTier) ?? 'unknown';
  if (source === 'codex' && record.type === 'session_meta') {
    const nextId = trimmed(payload.id);
    const sessionRef = nextId ? usageSessionReference('codex', nextId) : undefined;
    if (nextId && (nextId !== context.sessionId || context.observationCodexSessionRef && sessionRef !== context.observationCodexSessionRef)) {
      context.observationProvider = undefined; context.observationAccount = undefined; context.observationAuth = undefined;
      context.observationCodexBilling = undefined;
    }
    if (sessionRef) context.observationCodexSessionRef = sessionRef;
    context.sessionId = nextId || context.sessionId;
    context.parentId = text(payload.forked_from_id) || context.parentId;
    context.observationProvider = text(payload.model_provider) || context.observationProvider;
    const creator = trimmed(payload.creator_account_id);
    if (creator) context.observationAccount = accountReference('openai', creator);
    return null;
  }
  if (source === 'codex' && ['turn_context', 'thread_settings_applied', 'world_state'].includes(String(record.type))) {
    context.observationModel = modelFromRolloutEvent(record) ?? context.observationModel;
    if (record.type === 'turn_context') context.observationAuth = text(payload.auth_mode) || context.observationAuth;
    return null;
  }
  if (source === 'codex' && (record.type === 'token_usage_record' || record.type === 'compacted')) return codexCompactionObservation(record, context);
  if ((source === 'pi' || source === 'omp') && record.type === 'session') {
    context.sessionId = text(record.id) || context.sessionId;
    return null;
  }
  if (!['codex', 'claude', 'pi', 'omp', 'opencode'].includes(source)) return null;
  let usage: Obj = {}, id = '', model = context.observationModel ?? 'unknown';
  let clock = timestamp(record.timestamp ?? body.timestamp ?? obj(record.time).completed ?? obj(record.time).created);
  let provider = context.observationProvider ?? '', account = context.observationAccount ?? '', auth = context.observationAuth ?? '';
  let contextual: SessionContextObservation | undefined;
  let tokenParts = { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0 };
  let usageKnown = false, costUsd: number | null = null, reportedTotal = 0;
  let pricingFact: RequestPricingFact | undefined, requestKnown = false;
  let codexCoveredResponseId: string | undefined;
  let costScope: 'session-total' | undefined, costIncomplete = false;
  if (source === 'codex') {
    const event = payload.type === 'token_count' ? payload : obj(payload.msg);
    if (event.type !== 'token_count') return null;
    const info = obj(event.info), total = obj(info.total_token_usage), last = obj(info.last_token_usage);
    // A plan recorded alongside this call is positive evidence. Missing windows
    // are not evidence of API billing, and current login state cannot label history.
    if (!auth && ['openai', 'openai-codex'].includes(provider)) {
      const rate = obj(event.rate_limits ?? info.rate_limits);
      const plan = text(rate.plan_type).toLowerCase();
      if (['free', 'go', 'plus', 'pro', 'prolite', 'team', 'business', 'enterprise', 'edu', 'education'].includes(plan)) auth = 'subscription';
      else if (['api', 'api_key', 'apikey'].includes(plan)) auth = 'api';
    }
    // The usage cursor counts every token_count carrying an info object, even
    // an empty notification or a row later rejected for an invalid timestamp.
    if (!event.info || typeof event.info !== 'object') return null;
    const ordinal = context.observationCodexOrdinal = (context.observationCodexOrdinal ?? 0) + 1;
    const current = observationUsage(total), call = observationUsage(last);
    if ((!current && !call) || !clock) return null;
    model = readModel(info.model) ?? model;
    const key = 'model:' + model;
    const snapshot = codexUsageSnapshot(current, model);
    const repeated = snapshot !== undefined && snapshot === context.observationCodexSnapshot;
    const normalized = repeated ? null : pickCodexDelta(call, current, context.observationCodexTotals?.[key]);
    tokenParts = codexTokenParts(normalized ?? {});
    reportedTotal = count(normalized?.total_tokens);
    usageKnown = TOKEN_FIELDS.some(field => tokenParts[field] > 0) || reportedTotal > 0;
    requestKnown = !!call && usageKnown;
    if (usageKnown) {
      if (current) (context.observationCodexTotals ??= {})[key] = current;
      context.observationCodexSnapshot = snapshot;
    }
    const response = context.observationCodexResponses?.latest;
    if (usageKnown && response?.event.sessionId === context.sessionId && response.event.model === model
      && (sameCodexParts(response.event.tokenParts, tokenParts) || current && sameCodexParts(response.threadUsage, codexTokenParts(current)))) {
      codexCoveredResponseId = response.id;
      delete context.observationCodexResponses!.pending[response.id];
      delete context.observationCodexResponses!.latest;
    }
    id = context.observationCodexSessionRef
      ? createHash('sha256').update(codexEventKey(context.sessionId, ordinal)).digest('hex')
      : digest([record.timestamp, current ?? call]);
    const capacity = positive(info.model_context_window);
    if (capacity) context.observationLimit = capacity;
    if (typeof last.input_tokens === 'number') contextual = { usedTokens: count(last.input_tokens) + count(last.output_tokens), limitTokens: capacity ?? context.observationLimit ?? null, kind: 'recorded', observedAt: clock ?? '' };
  } else if (source === 'claude') {
    context.sessionId = trimmed(record.sessionId) || context.sessionId;
    if (record.isSidechain === true) return null;
    if (record.type === 'system' && record.subtype === 'compact_boundary') {
      const post = positive(obj(record.compactMetadata).postTokens);
      id = `compact:${text(record.uuid) || clock}`;
      contextual = { usedTokens: post, limitTokens: context.observationLimit ?? null, kind: 'post-compaction', observedAt: clock ?? '' };
    } else if (record.type === 'cost-state' && typeof record.totalCostUSD === 'number' && Number.isFinite(record.totalCostUSD) && record.totalCostUSD >= 0) {
      // Session totals are evidence, but cannot be allocated to individual requests.
      costUsd = Math.max(0, record.totalCostUSD - (context.observationCost ?? 0));
      context.observationCost = record.totalCostUSD;
      costScope = 'session-total'; costIncomplete = record.hasUnknownModelCost === true;
      id = `cost:${clock}`;
    } else {
      if (record.type !== 'assistant' || !Object.keys(obj(body.usage)).length) return null;
      usage = obj(body.usage); usageKnown = true;
      model = claudeStreamModel(undefined, body.model);
      const messageId = trimmed(body.id) || trimmed(record.uuid), requestId = trimmed(record.requestId);
      // Keep existing short keys compatible with offline snapshots. Hash longer
      // identifiers rather than truncating them into potentially identical keys.
      id = messageId.length > 120 || requestId.length > 120
        ? `call:sha256:${digest([messageId, requestId])}` : `call:${messageId}:${requestId}`;
      const normalized = normalizeClaudeUsage(usage);
      tokenParts = { input_tokens: normalized.input_tokens, output_tokens: normalized.output_tokens, cached_input_tokens: normalized.cached_input_tokens, cache_creation_input_tokens: normalized.cache_creation_input_tokens, reasoning_output_tokens: 0 };
      requestKnown = true;
      pricingFact = claudeRequestPricingFact(claudeMessageDedupKey(record) ?? id, clock ?? '', usage, trimmed(record.sessionId));
      const capacity = positive(record.context_window ?? usage.context_window);
      if (capacity) context.observationLimit = capacity;
      contextual = { usedTokens: tokenParts.input_tokens + tokenParts.cached_input_tokens + tokenParts.cache_creation_input_tokens, limitTokens: capacity ?? context.observationLimit ?? null, kind: 'request-input', observedAt: clock ?? '' };
      provider = text(record.provider ?? body.provider); auth = text(record.authType ?? body.authType);
    }
  } else {
    const data = source === 'opencode' ? Object.keys(body).length ? body : record : body;
    if (!['assistant', 'compaction'].includes(text(data.role ?? data.type))) return null;
    usage = obj(source === 'opencode' ? data.tokens : data.usage);
    if (!Object.keys(usage).length) return null;
    usageKnown = true;
    requestKnown = true;
    context.sessionId = text(data.sessionID ?? data.sessionId ?? record.sessionID ?? record.sessionId) || context.sessionId;
    model = text(obj(data.model).id ?? data.modelID ?? data.model) || model;
    provider = text(data.providerID ?? data.provider ?? obj(data.model).providerID);
    auth = text(data.authType ?? data.credential_type);
    account = text(data.accountId) ? accountReference(billing(provider, auth, '').service, text(data.accountId)) : '';
    clock ??= timestamp(obj(data.time).completed ?? obj(data.time).created);
    id = `call:${text(record.id ?? data.id)}`;
    if (source === 'opencode') {
      const cached = obj(usage.cache);
      tokenParts = { input_tokens: count(usage.input), output_tokens: count(usage.output), cached_input_tokens: count(usage.cacheRead ?? cached.read), cache_creation_input_tokens: count(usage.cacheWrite ?? cached.write), reasoning_output_tokens: count(usage.reasoningTokens ?? usage.reasoning) };
      reportedTotal = count(usage.totalTokens);
    } else {
      const { total_tokens, ...parts } = normalizePiUsage(usage);
      tokenParts = parts;
      reportedTotal = total_tokens;
    }
    const cost = source === 'opencode' ? data.cost : obj(usage.cost).total;
    if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) costUsd = cost;
    const capacity = positive(data.contextWindow ?? usage.contextWindow);
    contextual = { usedTokens: tokenParts.input_tokens + tokenParts.cached_input_tokens + tokenParts.cache_creation_input_tokens, limitTokens: capacity, kind: 'request-input', observedAt: clock ?? '' };
  }
  if (!clock || !context.sessionId || !id || id === 'call:') return null;
  const tokens = Math.max(reportedTotal, Object.values(tokenParts).reduce((a, b) => a + b, 0));
  if (usageKnown && !pricingFact) pricingFact = { ...tokenParts, id, timestamp: clock,
    ...(requestKnown ? { requestInputTokens: tokenParts.input_tokens + tokenParts.cached_input_tokens + tokenParts.cache_creation_input_tokens } : {}),
    ...(source === 'codex' ? {
      serviceTier: context.observationTier,
      ...(context.observationCodexSessionRef ? { sessionRef: context.observationCodexSessionRef } : {}),
      ...(account ? { accountRef: account } : {}),
    } : {}) };
  let costKind: SessionObservation['costKind'] = costUsd === null ? 'unknown' : 'recorded';
  if (costUsd === null && usageKnown && isModelPriced(model, source)) {
    costUsd = computeRowCost({ ...tokenParts, pricing_requests: pricingFact ? [pricingFact] : undefined, hour_start: clock, source, model, project: '', total_tokens: tokens, conversation_count: 0 });
    costKind = 'estimated';
  }
  // A token_count or compaction override only describes that particular request.
  if (source !== 'codex') context.observationModel = model;
  const proof = billing(provider, auth, account);
  if (source === 'codex' && usageKnown && proof.mode !== 'unknown') context.observationCodexBilling = { ...proof };
  return { id, source, sessionId: context.sessionId, timestamp: clock, model, tokens, usageKnown, costUsd, costKind,
    ...(codexCoveredResponseId ? { codexCoveredResponseId } : {}),
    ...(usageKnown ? { tokenParts, pricingFact, requestKnown } : {}),
    ...(costKind !== 'recorded' && pricingFact ? { costBasis: 'request-facts' as const } : {}),
    ...(costScope ? { costScope, costIncomplete } : {}),
    billing: proof, ...(contextual ? { context: { ...contextual, observedAt: clock } } : {}),
    ...(context.projectLabel ? { projectLabel: context.projectLabel } : {}), ...(context.profileId ? { profileId: context.profileId } : {}),
    ...(context.parentId ? { parentId: context.parentId } : {}), ...(source === 'codex' ? { replayKey: (() => {
      const info = obj(obj(payload.type === 'token_count' ? payload : payload.msg).info);
      return replayKey(info, clock);
    })() } : {}) };
}

export interface SessionActivity {
  /** Explicit transport completeness; accounting detailsComplete has a different meaning. */
  detailLevel?: 'summary' | 'full';
  /** Filterable model identities. A known model need not have per-session accounting in models. */
  modelNames?: string[];
  relation?: { parentId: string | null; relationKind: import('./session-insights.js').SessionRelationKind; relationConflict: boolean;
    /** Trusted naming metadata, available without full detail enrichment. Optional for older runtimes. */
    agentNickname?: string | null; agentRole?: string | null };
  insights?: SessionInsights;
  models?: SessionModelUsage[];
  detailsComplete?: boolean;
  costIncomplete?: boolean;
  unallocatedCostUsd?: number | null;
  taskSeconds?: number | null;
  taskTimingKind?: string;
  sessionTitle?: string;
  source: string; sessionId: string; projectLabel: string; model: string; lastActivityAt: string;
  tokens: number | null; sharePercent: number | null; costUsd: number | null;
  costKind: 'recorded' | 'estimated' | 'mixed' | 'unknown'; billing: SessionBilling;
  context: SessionContextObservation | null; profileId?: string;
}
export interface SessionActivitySnapshot {
  /** Actual server query bounds; notification targets read collected history instead of page filters. */
  range?: { fromDate: string; toDate: string; fromTime?: string; toTime?: string; sources?: string[]; kind: 'selected' | 'collected' };
  /** Present only on explicit lightweight previews; totals still describe the full scope. */
  sessionCount?: number;
  sessions: SessionActivity[]; totalTokens: number; attributedTokens: number; otherTokens: number;
  tokenTotalMismatch: boolean; missingSources: string[]; observedAt: string;
  billing: { service: string; mode: SessionBilling['mode']; accountRef: string | null; accountLabel?: string; tokens: number; costUsd: number | null; costKind: SessionActivity['costKind'];
    /** Exact contributing sessions; absent only in responses from older runtimes. */
    sessionRefs?: Pick<SessionActivity, 'source' | 'sessionId'>[];
    sessionCount?: number }[];
}
export interface SessionModelCostItem {
  category: TokenCostItem['category'];
  tokens: number | null;
  rateUsdPerMillion: number | null;
  /** Only confirmed components of the model amount; never an allocation of a reported total. */
  costUsd: number | null;
  knownCostUsd: number;
  conditions?: TokenCostItem['conditions'];
}
export interface SessionModelUsage {
  costBreakdown?: SessionModelCostItem[];
  pricing?: { matchedModel: string | null; table: string | null; matchMethod: string; rates: Record<string,number> | null; unpricedTokens: number; ruleReferences: string[]; assumptions:string[] };
  model: string; tokens: number; requests: number | null;
  input_tokens: number | null; output_tokens: number | null; cached_input_tokens: number | null;
  cache_creation_input_tokens: number | null; reasoning_output_tokens: number | null;
  costUsd: number | null; knownCostUsd: number; costKind: SessionActivity['costKind'];
  serviceTiers: string[];
}

export function mergeSessionObservation(previous: SessionObservation | undefined, next: SessionObservation): SessionObservation {
  if (!previous) return next;
  if (next.source === 'claude' && previous.tokenParts && next.tokenParts && previous.pricingFact && next.pricingFact) {
    if (!previous.tokens) return next;
    if (!next.tokens) return previous;
    const snapshot = claudeSnapshot(
      { ...next.tokenParts, total_tokens: next.tokens, conversation_count: 1, pricing_requests: [next.pricingFact] },
      { ...previous.tokenParts, total_tokens: previous.tokens, conversation_count: 1, pricing_requests: [previous.pricingFact] },
    );
    const { total_tokens: tokens, pricing_requests, conversation_count: _count, ...tokenParts } = snapshot;
    const pricingFact = pricing_requests![0]!;
    const latest = (next.context?.observedAt ?? next.timestamp) >= (previous.context?.observedAt ?? previous.timestamp) ? next : previous;
    return repriceObservation({
      ...latest, model: claudeStreamModel(previous.model, next.model), timestamp: previous.timestamp, tokens, tokenParts, pricingFact,
      ...(latest.context ? { context: { ...latest.context, usedTokens: pricingFact.requestInputTokens ?? null } } : {}),
    });
  }
  const merged = next.source === 'codex' && next.tokens < previous.tokens ? { ...next, tokens: previous.tokens, costUsd: previous.costUsd, costKind: previous.costKind,
    usageKnown: previous.usageKnown, tokenParts: previous.tokenParts, pricingFact: previous.pricingFact, requestKnown: previous.requestKnown, costBasis: previous.costBasis, costIncomplete: previous.costIncomplete }
    : next.timestamp >= previous.timestamp ? next : previous;
  const covered = merged.codexCoveredResponseId ?? previous.codexCoveredResponseId ?? next.codexCoveredResponseId;
  return covered ? { ...merged, codexCoveredResponseId: covered } : merged;
}

export interface PreparedSessionObservations { events: SessionObservation[]; missingSources: string[] }

/** Range-independent accounting: preserve cumulative deltas and inherited-prefix semantics. */
export function prepareSessionObservations(events: readonly SessionObservation[]): PreparedSessionObservations {
  const selected = new Map<string, SessionObservation>();
  // Resolve notification twins before time/fork filtering, including a marker
  // that was already published during an earlier incremental scan.
  const coveredResponses = new Set(events.filter(e => e.source === 'codex' && e.usageKnown && e.codexCoveredResponseId).map(e => e.codexCoveredResponseId!));
  for (const e of events) {
    if (e.source === 'codex' && e.codexCompactionId && coveredResponses.has(e.codexCompactionId)) continue;
    const key = JSON.stringify([e.source, e.sessionId, e.id]);
    selected.set(key, mergeSessionObservation(selected.get(key), e));
  }
  const cumulative = new Map<string, SessionObservation>();
  const ordered = [...selected.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp)).map(event => {
    if (!event.cumulative) return repriceObservation(event);
    const key = JSON.stringify([event.source,event.sessionId]);
    const previous = cumulative.get(key);
    // Settings copies and compacted snapshots can be older than the session high-water mark.
    if(previous&&event.tokens<previous.tokens)return {...event,tokens:0,costUsd:0};
    cumulative.set(key,event);
    const tokens = Math.max(0,event.tokens-(previous?.tokens??0));
    let tokenParts = event.tokenParts && (!previous || previous.tokenParts) ? Object.fromEntries(TOKEN_FIELDS.map(field=>[field,Math.max(0,event.tokenParts![field]-(previous?.tokenParts?.[field]??0))])) as unknown as TokenParts : undefined;
    if(tokenParts&&TOKEN_FIELDS.reduce((sum,field)=>sum+tokenParts![field],0)!==tokens)tokenParts=undefined;
    const estimatedTokenParts=event.estimatedTokenParts?Object.fromEntries(TOKEN_FIELDS.map(field=>[field,Math.max(0,event.estimatedTokenParts![field]-(previous?.estimatedTokenParts?.[field]??0))])) as unknown as TokenParts:undefined;
    // Missing historical breakdowns cannot allocate the next cumulative price to this delta.
    return repriceObservation({...event,tokens,tokenParts,estimatedTokenParts,costUsd:null,costKind:'unknown'});
  }).filter(event=>!event.cumulative||event.tokens>0);
  const bySession = new Map<string, SessionObservation[]>();
  for (const event of ordered.filter(e => e.source === 'codex')) {
    const rows = bySession.get(event.sessionId) ?? [];
    rows.push(event); bySession.set(event.sessionId, rows);
  }
  // Match only the inherited prefix. A later identical new call remains real usage.
  const inherited = new Set<SessionObservation>();
  const missingParents = new Set<string>();
  for (const rows of bySession.values()) {
    const parentId = rows[0]?.parentId;
    if (!parentId) continue;
    const parent = bySession.get(parentId);
    if (!parent) { missingParents.add('codex'); continue; }
    const copied = inheritedPrefix(rows.map(event => event.replayKey), parent.map(event => event.replayKey));
    for (const event of rows.slice(0, copied)) inherited.add(event);
  }
  const compactionResponses = new Set<string>();
  const unique = ordered.filter(event => {
    if (inherited.has(event)) return false;
    if (event.source !== 'codex' || !event.codexCompactionId) return true;
    // Native response IDs name one request even if a copied child log lost
    // its parent metadata. Resolve this before date-window selection as well.
    if (compactionResponses.has(event.codexCompactionId)) return false;
    compactionResponses.add(event.codexCompactionId);
    return true;
  });
  return { events: unique, missingSources: [...missingParents] };
}

export function summarizeSessionUsage(rows: readonly SessionUsageRow[], options: SessionMetricOptions) {
  const sources = new Set<string>();
  const antigravityModels = new Map<string, Set<string>>();
  let totalTokens = 0;
  for (const row of rows) {
    if (options.sources?.length && !options.sources.includes(row.source)) continue;
    const date = localDateAndHour(row.hour_start, options.timeZone).date;
    if ((options.fromDate && date < options.fromDate) || (options.toDate && date > options.toDate) || !inTimeBounds(row.hour_start, options)) continue;
    sources.add(row.source);
    const tokens = computeTokens(row);
    totalTokens += tokens;
    // antigravityProjectFromPath stores the conversation ID. Other projects can span many sessions.
    if (row.source !== 'antigravity' || tokens <= 0 || !row.project || row.project === 'unknown') continue;
    const model = typeof row.model === 'string' ? row.model.trim() : '';
    if (!model || model === 'unknown' || model === 'antigravity-unknown') continue;
    const models = antigravityModels.get(row.project) ?? new Set<string>();
    models.add(model);
    antigravityModels.set(row.project, models);
  }
  return { usageSources: [...sources].sort(), totalTokens, antigravityModels };
}

export function aggregateSessionActivity(events: readonly SessionObservation[], messages: readonly SessionMessage[], options: SessionMetricOptions & {
  totalTokens: number; now?: number; prepared?: PreparedSessionObservations; modelDetails?: boolean;
  antigravityModels?: ReadonlyMap<string, ReadonlySet<string>>;
}): SessionActivitySnapshot {
  const inRange = (source: string, stamp: string, usageBucket = false) => {
    if (options.sources?.length && !options.sources.includes(source)) return false;
    if (!Number.isFinite(Date.parse(stamp))) return false;
    if (!inTimeBounds(usageBucket ? toUtcHalfHourStart(stamp)! : stamp, options)) return false;
    const date = localDateAndHour(stamp, options.timeZone).date;
    return (!options.fromDate || date >= options.fromDate) && (!options.toDate || date <= options.toDate);
  };
  const prepared = options.prepared ?? prepareSessionObservations(events);
  const ordered = prepared.events;
  const groups = new Map<string, { row: SessionActivity; events: SessionObservation[] }>();
  const ensure = (source: string, sessionId: string, stamp: string, projectLabel?: string) => {
    const key = JSON.stringify([source, sessionId]);
    let group = groups.get(key);
    if (!group) {
      group = { row: { source, sessionId, projectLabel: projectLabel || '未识别项目', model: 'unknown', lastActivityAt: stamp, tokens: null, sharePercent: null, costUsd: null, costKind: 'unknown', billing: emptyBilling(), context: null }, events: [] };
      groups.set(key, group);
    }
    if (stamp > group.row.lastActivityAt) group.row.lastActivityAt = stamp;
    if (projectLabel) group.row.projectLabel = projectLabel;
    return group;
  };
  for (const m of messages) if (inRange(m.source, m.timestamp)) ensure(m.source, m.sessionId, m.timestamp, m.projectLabel);
  for (const e of ordered) {
    if (!inRange(e.source, e.timestamp, e.usageKnown)) continue;
    const g = ensure(e.source, e.sessionId, e.timestamp, e.projectLabel), row = g.row;
    g.events.push(e);
    if (e.usageKnown) row.tokens = (row.tokens ?? 0) + e.tokens;
    if (e.model !== 'unknown') row.model = e.model;
    if (e.context && (!row.context || e.context.observedAt >= row.context.observedAt)) row.context = e.context;
    if (e.profileId) row.profileId = e.profileId;
  }
  const attributedTokens = [...groups.values()].reduce((sum, g) => sum + (g.row.tokens ?? 0), 0);
  const totalTokens = Math.max(attributedTokens, Math.max(0, options.totalTokens));
  const services = new Map<string, SessionActivitySnapshot['billing'][number]>();
  const serviceCosts = new Map<string, Set<string>>();
  const serviceSessions = new Map<string, Set<string>>();
  const addBilling = (proof: SessionBilling, tokens: number, costUsd: number | null, costKind: string, session?: SessionActivity) => {
    const key = JSON.stringify([proof.service, proof.mode, proof.accountRef]);
    const service = services.get(key) ?? { service: proof.service, mode: proof.mode, accountRef: proof.accountRef, tokens: 0, costUsd: null, costKind: 'unknown' as const, sessionRefs: [] };
    if (session) {
      const refs = serviceSessions.get(key) ?? new Set<string>();
      const ref = JSON.stringify([session.source, session.sessionId]);
      if (!refs.has(ref)) service.sessionRefs!.push({ source: session.source, sessionId: session.sessionId });
      refs.add(ref); serviceSessions.set(key, refs);
    }
    service.tokens += tokens;
    if (costUsd !== null) service.costUsd = (service.costUsd ?? 0) + costUsd;
    const kinds = serviceCosts.get(key) ?? new Set<string>();
    if (tokens > 0 || costUsd !== null) kinds.add(costKind);
    service.costKind = kinds.size === 1 ? [...kinds][0] as SessionActivity['costKind'] : kinds.size > 1 ? 'mixed' : 'unknown';
    serviceCosts.set(key, kinds); services.set(key, service);
  };
  const sessions = [...groups.values()].map(g => {
    const row = g.row;
    const totals = g.events.filter(event => event.costScope === 'session-total');
    const calls = g.events.filter(event => event.usageKnown);
    const services = new Set(calls.map(event => event.billing.service).filter(service => service !== 'unknown'));
    const modes = new Set(calls.map(event => event.billing.mode));
    const accounts = new Set(calls.map(event => event.billing.accountRef));
    row.billing = { service: services.size > 1 ? 'mixed' : [...services][0] ?? 'unknown', mode: modes.size === 1 ? [...modes][0]! : 'unknown',
      accountRef: accounts.size === 1 ? [...accounts][0]! : null, evidence: services.size ? 'recorded' : 'unknown' };
    const costs = totals.length ? totals : calls;
    const knownCosts = costs.filter(event => event.costUsd !== null);
    row.costUsd = knownCosts.length ? knownCosts.reduce((sum, event) => sum + event.costUsd!, 0) : null;
    const kinds = new Set(costs.filter(event => event.tokens > 0 || event.costUsd !== null).map(event => event.costKind));
    if (costs.some(event => event.costIncomplete || event.costUsd === null && event.tokens > 0)) row.costIncomplete = true;
    if (costs.some(event => event.costIncomplete)) kinds.add('unknown');
    row.costKind = kinds.size === 1 ? [...kinds][0]! : kinds.size > 1 ? 'mixed' : 'unknown';
    const names = new Set(calls.map(event => event.model));
    if (row.model !== 'unknown') names.add(row.model);
    if (row.source === 'antigravity') for (const model of options.antigravityModels?.get(row.sessionId) ?? []) names.add(model);
    row.modelNames = [...names];
    // Multiple models in one bucket have no reliable order. Keep them all searchable without guessing the last.
    if (row.model === 'unknown' && row.modelNames.length === 1) row.model = row.modelNames[0]!;
    if (options.modelDetails !== false) row.models = summarizeSessionModels(calls);
    row.detailsComplete = calls.length > 0 && calls.every(event => event.tokenParts && TOKEN_FIELDS.reduce((sum, key) => sum + event.tokenParts![key], 0) === event.tokens);
    row.unallocatedCostUsd = totals.length ? row.costUsd : null;
    row.sharePercent = row.tokens !== null && totalTokens > 0 ? row.tokens / totalTokens * 100 : null;
    for (const event of calls) addBilling(event.billing, event.tokens, totals.length ? null : event.costUsd, totals.length ? 'unknown' : event.costIncomplete ? 'mixed' : event.costKind, row);
    for (const event of totals) addBilling(event.billing, 0, event.costUsd, event.costIncomplete ? 'mixed' : event.costKind, row);
    return row;
  }).sort((a, b) => (b.tokens ?? -1) - (a.tokens ?? -1) || b.lastActivityAt.localeCompare(a.lastActivityAt));
  if (totalTokens > attributedTokens) addBilling(emptyBilling(), totalTokens - attributedTokens, null, 'unknown');
  return { sessions, totalTokens, attributedTokens, otherTokens: Math.max(0, totalTokens - attributedTokens), tokenTotalMismatch: attributedTokens > options.totalTokens,
    missingSources: [...new Set([...(options.missingSources ?? []), ...prepared.missingSources])], observedAt: new Date(options.now ?? Date.now()).toISOString(), billing: [...services.values()].sort((a, b) => b.tokens - a.tokens) };
}

function repriceObservation(event: SessionObservation): SessionObservation {
  const parts=event.tokenParts??event.estimatedTokenParts;
  if (!event.usageKnown || !parts || event.costKind === 'recorded' || event.costBasis !== 'request-facts') return event;
  const cost = explainRowCost({ ...parts, pricing_requests: event.pricingFact ? [event.pricingFact] : undefined,
    hour_start: event.timestamp, source: event.source, model: event.model, project: '', total_tokens: event.tokens, conversation_count: 0 });
  return { ...event, costUsd: cost.costUsd, costKind: cost.costUsd === null ? 'unknown' : 'estimated', costIncomplete: cost.unpricedTokens > 0 };
}
function summarizeSessionModels(events: SessionObservation[]): SessionModelUsage[] {
  const groups = new Map<string, SessionObservation[]>();
  for (const event of events) { const rows = groups.get(event.model) ?? []; rows.push(event); groups.set(event.model, rows); }
  return [...groups].map(([model, rows]) => {
    const complete = rows.every(row => !!row.tokenParts);
    const kinds = new Set(rows.map(row => row.costKind));
    const knownCostUsd = rows.reduce((sum, row) => sum + (row.costUsd ?? 0), 0);
    const parts = Object.fromEntries(TOKEN_FIELDS.map(key => [key, complete ? rows.reduce((sum, row) => sum + row.tokenParts![key], 0) : null])) as Record<typeof TOKEN_FIELDS[number], number | null>;
    const costItems = new Map<string, SessionModelCostItem>();
    const explanations = rows.map(row => {
      const quantities = row.tokenParts ?? row.estimatedTokenParts;
      const explanation = quantities ? explainRowCost({ ...quantities, pricing_requests: row.pricingFact ? [row.pricingFact] : undefined, hour_start: row.timestamp, source: row.source, model, project: '', total_tokens: row.tokens, conversation_count: 0 }) : null;
      const canExplainCost = Boolean(row.tokenParts && row.usageKnown && row.costBasis === 'request-facts' && row.costKind !== 'recorded');
      const rates = getModelPricingRates(model, { source: row.source });
      const items: TokenCostItem[] = explanation?.items ?? (['input', 'cache_read', 'cache_write', 'output'] as const).map(category => ({ category, tokens: 0, rateUsdPerMillion: rates?.[category] ?? null, costUsd: null }));
      for (const item of items) {
        const costUsd = canExplainCost ? item.costUsd : null;
        const contribution: SessionModelCostItem = { ...item, tokens: row.tokenParts ? item.tokens : null, costUsd, knownCostUsd: costUsd ?? 0 };
        const key = JSON.stringify([item.category, item.rateUsdPerMillion, !!item.conditions,
          item.conditions?.serviceTier, item.conditions?.minInputTokens, item.conditions?.maxInputTokens]);
        const previous = costItems.get(key);
        costItems.set(key, previous ? { ...contribution,
          tokens: previous.tokens === null || contribution.tokens === null ? null : previous.tokens + contribution.tokens,
          costUsd: previous.costUsd === null || costUsd === null ? null : previous.costUsd + costUsd,
          knownCostUsd: previous.knownCostUsd + contribution.knownCostUsd,
        } : contribution);
      }
      return explanation;
    }).filter((explanation): explanation is NonNullable<typeof explanation> => explanation !== null);
    const first=explanations[0];
    return { ...parts, model, costBreakdown: [...costItems.values()], tokens: rows.reduce((sum, row) => sum + row.tokens, 0), requests: rows.every(row => row.requestKnown === true) ? rows.length : null,
      ...(first?{pricing:{matchedModel:first.matchedModel,table:first.priceTable,matchMethod:first.matchMethod,rates:first.costKind==='unpriced'?null:Object.fromEntries(Object.entries(getModelPricingRates(model,{source:rows[0]!.source})??{})),unpricedTokens:explanations.reduce((sum,e)=>sum+e.unpricedTokens,0),ruleReferences:[...new Set(explanations.flatMap(e=>e.requestPricing?.ruleReferences??[]))],assumptions:[...new Set(rows.flatMap(e=>e.costAssumption?[e.costAssumption]:[]))]}}:{}),
      costUsd: rows.some(row => row.costUsd === null || row.costIncomplete) ? null : knownCostUsd, knownCostUsd,
      costKind: kinds.size === 1 ? [...kinds][0]! : 'mixed' as const, serviceTiers: [...new Set(rows.map(row => row.pricingFact?.serviceTier ?? 'unknown'))] };
  }).sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model));
}
