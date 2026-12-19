import { readAnalysisNotes } from './analysis-notes.js';
import { buildTasks, taskPage, type DevelopmentTask, type TaskFilter, type TaskReport } from './task-analysis.js';
import { resolveAggregateWindow } from './aggregate.js';
import { resolveLocalCollectSince } from './config.js';
import type { LocalApiDeps } from './server/state.js';
import { computeTokens, getPricingFingerprint, getPricingSnapshot } from './pricing/index.js';
import { aggregateSessionActivity, prepareSessionObservations, type PreparedSessionObservations, type SessionActivity, type SessionActivitySnapshot, type SessionObservation } from './session-observation.js';
import { readSessionHistory, isSessionHistoryCurrent, canCacheSessionHistory, type SessionHistory } from './session-collector.js';
import type { SessionMetricOptions, SessionMessage } from './session-metrics.js';
import { aggregateTaskTiming, attributeTaskTimingEvents, type SessionTimingEvent } from './task-timing.js';
import { attachSessionTitles, sessionTitleKey } from './session-titles.js';
import { enrichSessionInsights, type SessionEvidence } from './session-insights.js';
import { pageSessionList, selectSessionList, sessionKey, sessionTree, type SessionDetailResponse, type SessionListPage, type SessionListQuery } from './session-list.js';
import { localDateAndHour } from './timezone.js';
import { inTimeBounds, type UsageBounds } from './usage-window.js';
import { buildPerformanceReport, type PerformanceFilters, type PerformanceReport } from './performance-analysis.js';
import { HTTPException } from 'hono/http-exception';

export interface SessionRangeQuery { days: number; bounds?: UsageBounds; sources?: string[]; collected?: boolean }
interface RangeState {
  history: SessionHistory; prepared: PreparedSessionObservations; options: SessionMetricOptions; snapshot: SessionActivitySnapshot;
  modelRows: Map<string, SessionActivity>; clocks?: { messages: Map<string, SessionMessage[]>; timings: Map<string, SessionTimingEvent[]> };
  durations: Map<string, ReturnType<typeof aggregateTaskTiming>>;
  tasks?: { revision: number; rows: DevelopmentTask[] };
  hydrations: Map<string, Promise<SessionActivity[]>>;
}

function markRelationCycles(rows: SessionActivity[]): void {
  const byId = new Map(rows.map(row => [sessionKey(row), row])), checked = new Set<string>();
  for (const row of rows) {
    const path: SessionActivity[] = [], positions = new Map<string, number>();
    let cursor: SessionActivity | undefined = row;
    while (cursor?.relation?.parentId && !checked.has(sessionKey(cursor))) {
      const id = sessionKey(cursor), position = positions.get(id);
      if (position !== undefined) {
        for (const member of path.slice(position)) member.relation!.relationConflict = true;
        break;
      }
      positions.set(id, path.length); path.push(cursor);
      cursor = byId.get(sessionKey({ source: cursor.source, sessionId: cursor.relation.parentId }));
    }
    for (const member of path) checked.add(sessionKey(member));
  }
}

/** Per-runtime caches. Page numbers never duplicate the expensive range snapshot. */
export class SessionQueryService {
  private readonly ranges = new Map<string, RangeState>();
  private readonly usage = new Map<string, { usageSources: string[]; totalTokens: number }>();
  private readonly historyIds = new WeakMap<SessionObservation[], number>();
  private nextHistoryId = 0;
  private prepared = new WeakMap<SessionObservation[], PreparedSessionObservations>();
  private pricing = getPricingSnapshot();
  private readonly pendingRanges = new Map<string, Promise<RangeState>>();
  private cacheRevision = '';

  constructor(private readonly deps: LocalApiDeps, private readonly readHistory: typeof readSessionHistory) {}

  private refreshCaches(): string {
    const revision = JSON.stringify([this.deps.bucketStore.getRevision(), resolveLocalCollectSince(this.deps.getConfig()), getPricingFingerprint()]);
    if (revision !== this.cacheRevision) { this.cacheRevision = revision; this.ranges.clear(); this.usage.clear(); }
    const pricing = getPricingSnapshot();
    if (pricing.builtin !== this.pricing.builtin || pricing.overlay !== this.pricing.overlay || pricing.manual !== this.pricing.manual) {
      this.pricing = pricing; this.prepared = new WeakMap();
    }
    for (const [key, state] of this.ranges) if (!canCacheSessionHistory(state.history)) this.ranges.delete(key);
    return revision;
  }

  private summarizeUsage(options: UsageBounds & { fromDate: string; toDate: string; sources?: string[] }) {
    const key = JSON.stringify([options.fromDate, options.toDate, options.fromTime, options.toTime, options.sources]);
    const cached = this.usage.get(key);
    if (cached) return cached;
    const sources = new Set<string>();
    let totalTokens = 0;
    for (const row of this.deps.bucketStore.getSessionRows()) {
      if (options.sources && !options.sources.includes(row.source)) continue;
      const date = localDateAndHour(row.hour_start).date;
      if (date < options.fromDate || date > options.toDate || !inTimeBounds(row.hour_start, options)) continue;
      sources.add(row.source);
      totalTokens += computeTokens(row);
    }
    const summary = { usageSources: [...sources].sort(), totalTokens };
    this.usage.set(key, summary);
    if (this.usage.size > 12) this.usage.delete(this.usage.keys().next().value!);
    return summary;
  }

  private async range(query: SessionRangeQuery): Promise<RangeState> {
    const key = JSON.stringify([this.refreshCaches(), query]);
    const pending = this.pendingRanges.get(key);
    if (pending) return pending;
    const operation = this.buildRange(query);
    this.pendingRanges.set(key, operation);
    try { return await operation; }
    finally { if (this.pendingRanges.get(key) === operation) this.pendingRanges.delete(key); }
  }

  private async buildRange(query: SessionRangeQuery): Promise<RangeState> {
    // Retry inside this operation: range(query) may still point to our own
    // pending Promise when only session history changes during the await.
    for (let attempt = 0; attempt < 3; attempt++) {
    const revision = this.refreshCaches();
    const bucketRevision = this.deps.bucketStore.getRevision();
    const window = resolveAggregateWindow(query.days, this.deps.bucketStore.reportSince(resolveLocalCollectSince(this.deps.getConfig())), undefined, query.bounds);
    const fromDate = query.collected ? window.statsSinceDate : window.fromDate > window.statsSinceDate ? window.fromDate : window.statsSinceDate;
    const options = { ...query.bounds, fromDate, toDate: window.toDate, ...(query.sources?.length ? { sources: [...new Set(query.sources)].sort() } : {}) };
    const { usageSources, totalTokens } = this.summarizeUsage(options);
    const history = await this.readHistory(this.deps.dataDir, usageSources, options);
    if (this.refreshCaches() !== revision || !isSessionHistoryCurrent(history)) continue;
    let historyId = this.historyIds.get(history.observations);
    if (!historyId) { historyId = ++this.nextHistoryId; this.historyIds.set(history.observations, historyId); }
    const key = JSON.stringify([historyId, bucketRevision, options, history.missingSources, usageSources, Boolean(query.collected)]);
    const hit = this.ranges.get(key);
    if (hit) { this.ranges.delete(key); this.ranges.set(key, hit); return hit; }
    let prepared = this.prepared.get(history.observations);
    if (!prepared) { prepared = prepareSessionObservations(history.observations); this.prepared.set(history.observations, prepared); }
    const observed = new Set(history.observations.filter(event => event.usageKnown).map(event => event.source));
    const missingSources = [...new Set([...history.missingSources, ...usageSources.filter(source => !observed.has(source))])];
    const snapshot = aggregateSessionActivity([], history.messages, { ...options, prepared, modelDetails: false, missingSources,
      totalTokens, now: this.deps.demo ? Date.parse(this.deps.demo.referenceTime) : undefined });
    snapshot.range = { fromDate, toDate: window.toDate, ...(query.bounds?.fromTime ? { fromTime: query.bounds.fromTime } : {}), ...(query.bounds?.toTime ? { toTime: query.bounds.toTime } : {}), kind: query.collected ? 'collected' : 'selected' };
    const metadata = new Map<string, SessionEvidence[]>();
    for (const event of history.evidence) if (event.kind === 'metadata') {
      const id = sessionKey(event), group = metadata.get(id) ?? []; group.push(event); metadata.set(id, group);
    }
    for (const row of snapshot.sessions) {
      const events = (metadata.get(sessionKey(row)) ?? []).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
      const parentId = [...events].reverse().find(event => event.parentId)?.parentId ?? null;
      const relationKind = [...events].reverse().find(event => event.relationKind)?.relationKind ?? 'unknown';
      row.relation = { parentId, relationKind, relationConflict: events.some(event => event.relationConflict) || new Set(events.map(event => event.parentId).filter(Boolean)).size > 1,
        agentNickname: [...events].reverse().find(event => event.agentNickname?.trim())?.agentNickname ?? null,
        agentRole: [...events].reverse().find(event => event.agentRole?.trim())?.agentRole ?? null };
    }
    markRelationCycles(snapshot.sessions);
    const state: RangeState = { history, prepared, options, snapshot, modelRows: new Map(), durations: new Map(), hydrations: new Map() };
    if (canCacheSessionHistory(history)) this.ranges.set(key, state);
    while (this.ranges.size > 12) this.ranges.delete(this.ranges.keys().next().value!);
    return state;
    }
    throw new HTTPException(503, { message: 'SESSION_HISTORY_CHANGED',
      res: Response.json({ success: false, message: 'SESSION_HISTORY_CHANGED', data: null }, { status: 503 }) });
  }

  private async titled(state: RangeState, rows = state.snapshot.sessions): Promise<SessionActivity[]> {
    const result = rows.map(row => ({ ...row, billing: { ...row.billing } }));
    if (this.deps.demo) for (const row of result) row.sessionTitle = state.history.titles.get(sessionTitleKey(row.source, row.sessionId))?.title;
    else await attachSessionTitles(result, state.history.titles);
    return result;
  }

  private labels(snapshot: SessionActivitySnapshot): void {
    const labels = new Map<string, Set<string>>();
    for (const provider of (this.deps.getQuotaState?.() ?? this.deps.quota?.getState())?.providers ?? []) if (provider.provenance?.accountRef) {
      const names = labels.get(provider.provenance.accountRef) ?? new Set<string>();
      names.add(provider.profileLabel ?? '默认账号'); labels.set(provider.provenance.accountRef, names);
    }
    for (const row of [...snapshot.sessions.map(session => session.billing), ...snapshot.billing]) if (row.accountRef && labels.has(row.accountRef)) row.accountLabel = [...labels.get(row.accountRef)!].join(' / ');
  }

  private timing(state: RangeState, row: Pick<SessionActivity, 'source' | 'sessionId'>) {
    const id = sessionKey(row), cached = state.durations.get(id);
    if (cached) return cached;
    if (!state.clocks) {
      const messages = new Map<string, SessionMessage[]>(), timings = new Map<string, SessionTimingEvent[]>();
      for (const message of state.history.messages) { const key = sessionKey(message), group = messages.get(key) ?? []; group.push(message); messages.set(key, group); }
      for (const event of attributeTaskTimingEvents(state.history.timingEvents, state.history.codexParents)) { const key = sessionKey(event), group = timings.get(key) ?? []; group.push(event); timings.set(key, group); }
      state.clocks = { messages, timings };
    }
    const metric = aggregateTaskTiming(state.clocks.messages.get(id) ?? [], state.clocks.timings.get(id) ?? [], state.options);
    state.durations.set(id, metric);
    return metric;
  }

  async list(query: SessionRangeQuery, filters: SessionListQuery): Promise<SessionListPage> {
    const state = await this.range(query);
    const search = Boolean(filters.q?.trim());
    let sessions = search ? await this.titled(state) : state.snapshot.sessions;
    if (filters.sort === 'duration') sessions = sessions.map(row => ({ ...row, taskSeconds: this.timing(state, row).taskSeconds }));
    const page = pageSessionList({ ...state.snapshot, sessions }, filters);
    if (!search) page.sessions = await this.titled(state, page.sessions);
    page.sessions = page.sessions.map(row => {
      const timing = this.timing(state, row);
      return { source: row.source, sessionId: row.sessionId, sessionTitle: row.sessionTitle, projectLabel: row.projectLabel, model: row.model,
      lastActivityAt: row.lastActivityAt, tokens: row.tokens, costUsd: row.costUsd, costKind: row.costKind, sharePercent: row.sharePercent,
      taskSeconds: timing.taskSeconds, taskTimingKind: timing.taskTimingKind,
      billing: row.billing, context: null, modelNames: row.modelNames, relation: row.relation, detailLevel: 'summary' };
    });
    if (page.range) page.range = { ...page.range, sources: query.sources ?? [] };
    this.labels(page);
    return page;
  }

  async subscriptionUsage() {
    const { snapshot } = await this.range({ days: 30 });
    return { range: snapshot.range, usage: snapshot.billing.flatMap(row =>
      row.mode === 'subscription' && row.accountRef ? [{ accountRef: row.accountRef, service: row.service,
        tokens: row.tokens, costUsd: row.costUsd, costKind: row.costKind, sessions: row.sessionRefs?.length ?? null }] : []) };
  }

  async tasks(query: SessionRangeQuery, filter: TaskFilter): Promise<TaskReport> {
    const [state, notes] = await Promise.all([this.range(query), readAnalysisNotes(this.deps.dataDir)]);
    if (state.tasks?.revision !== notes.revision) {
      const rows = buildTasks(state.snapshot.sessions, state.history, state.options, notes, state.prepared.events);
      state.tasks = { revision: notes.revision, rows };
    }
    const { snapshot, tasks } = state;
    // Resolve live titles separately so a rename or deletion cannot outlive a cached projection.
    const page = filter.q?.trim() ? undefined : taskPage(tasks.rows, filter);
    const keys = page && new Set(page.tasks.flatMap(t => t.members.map(sessionKey)));
    const targets = keys ? snapshot.sessions.filter(row => keys.has(sessionKey(row))) : snapshot.sessions;
    const titles = new Map((await this.titled(state, targets)).map(row => [sessionKey(row), row.sessionTitle]));
    const rows = (page?.tasks ?? tasks.rows).map(t => ({ ...t, members: t.members.map(m => ({ ...m, title: titles.get(sessionKey(m)) })) }));
    const result = page ? { ...page, tasks: rows } : taskPage(rows, filter);
    for (const task of result.tasks) for (const member of task.members) {
      const timing = this.timing(state, member);
      if (timing.taskSeconds !== null && timing.taskTimingKind !== 'empty') {
        member.execution = { seconds: timing.taskSeconds, estimated: timing.taskTimingKind !== 'recorded' };
      }
    }
    return { ...result, revision: notes.revision, otherTokens: snapshot.otherTokens,
      missingSources: snapshot.missingSources, tokenTotalMismatch: snapshot.tokenTotalMismatch, range: snapshot.range };
  }

  async performance(query: SessionRangeQuery, filters: PerformanceFilters): Promise<PerformanceReport> {
    const state = await this.range(query);
    return buildPerformanceReport(state.history.evidence, await this.titled(state), { ...state.options, ...filters });
  }

  private async hydrate(state: RangeState, identities?: Set<string>): Promise<SessionActivity[]> {
    const key = identities ? JSON.stringify([...identities].sort()) : 'all';
    let pending = state.hydrations.get(key);
    if (!pending) {
      pending = this.buildHydration(state, identities);
      state.hydrations.set(key, pending);
      while (state.hydrations.size > 12) state.hydrations.delete(state.hydrations.keys().next().value!);
      const operation = pending;
      void operation.catch(() => { if (state.hydrations.get(key) === operation) state.hydrations.delete(key); });
    }
    // API consumers filter responses and apply live account labels. Neither may
    // mutate the cached model/insight objects shared with later requests.
    const cloned = structuredClone(await pending);
    for (const row of cloned) delete row.sessionTitle;
    const result = await this.titled(state, cloned);
    const titles = new Map(result.map(row => [sessionKey(row), row.sessionTitle]));
    for (const row of result) for (const related of [...(row.insights?.relatedUsage ?? []), ...(row.insights?.dispatches ?? [])]) {
      if (titles.has(sessionKey(related))) related.sessionTitle = titles.get(sessionKey(related));
    }
    return result;
  }

  private async buildHydration(state: RangeState, identities?: Set<string>): Promise<SessionActivity[]> {
    const selected = state.snapshot.sessions.filter(row => !identities || identities.has(sessionKey(row)));
    const missing = new Set(selected.filter(row => !state.modelRows.has(sessionKey(row))).map(sessionKey));
    if (missing.size) {
      const prepared = { ...state.prepared, events: state.prepared.events.filter(event => missing.has(sessionKey(event))) };
      const full = aggregateSessionActivity([], state.history.messages.filter(message => missing.has(sessionKey(message))), { ...state.options, prepared, totalTokens: state.snapshot.totalTokens });
      for (const row of full.sessions) state.modelRows.set(sessionKey(row), row);
    }
    const result = await this.titled(state, structuredClone(selected.map(row => state.modelRows.get(sessionKey(row))!)));
    for (const row of result) {
      const metric = this.timing(state, row); row.taskSeconds = metric.taskSeconds; row.taskTimingKind = metric.taskTimingKind; row.detailLevel = 'full';
    }
    const keys = new Set(result.map(sessionKey));
    const inWindow = (stamp: string) => { const date = localDateAndHour(stamp).date; return date >= state.options.fromDate! && date <= state.options.toDate! && inTimeBounds(stamp, state.options); };
    enrichSessionInsights(result, state.history.messages.filter(message => keys.has(sessionKey(message)) && inWindow(message.timestamp)),
      state.history.evidence.filter(event => event.kind === 'metadata' || inWindow(event.timestamp)), state.snapshot.sessions);
    const allRows = new Map(state.snapshot.sessions.map(row => [sessionKey(row), row]));
    for (const row of result) if (row.insights) {
      row.insights.orphan = Boolean(row.insights.parentId && !allRows.has(sessionKey({ source: row.source, sessionId: row.insights.parentId })));
      if (allRows.get(sessionKey(row))?.relation?.relationConflict) row.insights.relationConflict = true;
      if (this.deps.demo) row.insights.resumeCommand = null;
    }
    return result;
  }

  async full(query: SessionRangeQuery): Promise<SessionActivitySnapshot> {
    const state = await this.range(query);
    const snapshot = { ...state.snapshot, sessions: await this.hydrate(state), billing: state.snapshot.billing.map(row => ({ ...row })) };
    this.labels(snapshot);
    return snapshot;
  }

  async detail(query: SessionRangeQuery, target: Pick<SessionActivity, 'source' | 'sessionId'>): Promise<SessionDetailResponse> {
    const state = await this.range(query), id = sessionKey(target);
    const row = state.snapshot.sessions.find(row => sessionKey(row) === id);
    if (!row) return { session: null, range: state.snapshot.range };
    const { children } = sessionTree(state.snapshot.sessions), members = new Set([id]), pending = [row];
    for (let index = 0; index < pending.length; index++) for (const child of children.get(sessionKey(pending[index]!)) ?? []) if (!members.has(sessionKey(child))) { members.add(sessionKey(child)); pending.push(child); }
    const sessions = await this.hydrate(state, members);
    const snapshot = { ...state.snapshot, sessions, billing: [] };
    this.labels(snapshot);
    return { session: sessions.find(row => sessionKey(row) === id) ?? null, range: state.snapshot.range };
  }

  async export(query: SessionRangeQuery, filters: SessionListQuery): Promise<SessionActivity[]> {
    const full = await this.full(query);
    return selectSessionList(full, filters).selected;
  }
}
