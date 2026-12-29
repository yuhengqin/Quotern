import { usageSessionReference } from './account-reference.js';
import type { AnalysisNotes, TaskReview } from './analysis-notes.js';
import type { SessionHistory } from './session-collector.js';
import type { SessionEvidence } from './session-insights.js';
import { sessionKey } from './session-list.js';
import type { SessionActivity, SessionActivitySnapshot, SessionObservation } from './session-observation.js';
import { localDateAndHour } from './timezone.js';
import { inTimeBounds, type UsageBounds } from './usage-window.js';

export interface TaskMember {
  ref: string;
  source: string;
  sessionId: string;
  title?: string;
  project: string;
  models: string[];
  relation: 'session' | 'subagent' | 'dispatch' | 'fork' | 'conflict';
  first: string;
  last: string;
  execution?: { seconds: number; estimated: boolean };
  tokens: number | null;
  costUsd: number | null;
  costIncomplete: boolean;
  costKind: SessionActivity['costKind'];
  retries: number | null;
  compactions: number | null;
  errors: number | null;
  edits: number | null;
  complete: boolean;
  commits: string[];
  tests: { at: string; passed: boolean }[];
}
export interface DevelopmentTask {
  id: string;
  review?: TaskReview;
  members: TaskMember[];
  first: string;
  last: string;
  elapsedSeconds: number | null;
  tokens: number | null;
  tokensIncomplete: boolean;
  costUsd: number | null;
  costIncomplete: boolean;
  retries: number | null;
  compactions: number | null;
  errors: number | null;
  signalCoverage: number;
}
export interface TaskFilter { page: number; sort: 'recent' | 'tokens' | 'cost' | 'duration'; project?: string; q?: string }
export interface TaskReport {
  revision: number;
  tasks: DevelopmentTask[];
  projects: string[];
  projectCounts?: Record<string, number>;
  total: number;
  page: number;
  pages: number;
  otherTokens: number;
  missingSources: string[];
  tokenTotalMismatch: boolean;
  range: SessionActivitySnapshot['range'];
}

function sum(values: (number | null)[]): number | null {
  return values.reduce<number | null>((n, v) => v === null ? n : (n ?? 0) + v, null);
}

function summarize(id: string, members: TaskMember[], review?: TaskReview): DevelopmentTask {
  members.sort((a, b) => a.first.localeCompare(b.first) || a.ref.localeCompare(b.ref));
  const first = members[0].first, last = members.reduce((latest, m) => m.last > latest ? m.last : latest, first);
  const elapsed = Date.parse(last) - Date.parse(first);
  return { id, review, members, first, last, elapsedSeconds: elapsed > 0 ? Math.round(elapsed / 1000) : null,
    tokens: sum(members.map(m => m.tokens)), tokensIncomplete: members.some(m => m.tokens === null),
    costUsd: sum(members.map(m => m.costUsd)), costIncomplete: members.some(m => m.costIncomplete),
    retries: sum(members.map(m => m.retries)), compactions: sum(members.map(m => m.compactions)),
    errors: sum(members.map(m => m.errors)), signalCoverage: members.filter(m => m.complete).length };
}

/** Group only in-range, disjoint own usage. An explicit review freezes its membership across refreshes. */
export function buildTasks(sessions: SessionActivity[], history: Pick<SessionHistory, 'evidence' | 'messages'>, bounds: UsageBounds, notes: AnalysisNotes, observations: SessionObservation[] = []) {
  const refs = new Map<string, string>(), byRef = new Map<string, TaskMember>();
  const assigned = new Map<string, TaskReview>();
  for (const review of notes.tasks) for (const ref of review.members) assigned.set(ref, review);
  for (const row of sessions) {
    const ref = usageSessionReference(row.source, row.sessionId);
    refs.set(sessionKey(row), ref);
    byRef.set(ref, { ref, source: row.source, sessionId: row.sessionId, title: row.sessionTitle, project: row.projectLabel,
      models: row.modelNames?.length ? row.modelNames : [row.model], first: row.lastActivityAt, last: row.lastActivityAt,
      relation: row.relation?.relationConflict ? 'conflict' : row.relation?.relationKind === 'fork' ? 'fork'
        : row.relation?.relationKind === 'subagent' ? 'subagent' : 'session',
      tokens: row.tokens, costUsd: row.costUsd, costIncomplete: row.costUsd === null || !!row.costIncomplete,
      costKind: row.costKind, retries: null, errors: null, compactions: null, edits: null, complete: false, commits: [], tests: [] });
  }
  const inScope = (stamp: string) => {
    if (!Number.isFinite(Date.parse(stamp)) || !inTimeBounds(stamp, bounds)) return false;
    const date = localDateAndHour(stamp).date;
    return (!bounds.fromDate || date >= bounds.fromDate) && (!bounds.toDate || date <= bounds.toDate);
  };
  const events = new Map<string, SessionEvidence[]>();
  // Retain original event IDs, avoiding a second serialized copy of the entire evidence index.
  const forks = new Map<string, string>(), inherited = new Map<string, Set<string>>();
  for (const row of sessions) {
    if (row.relation?.relationKind !== 'fork' || row.relation.relationConflict || !row.relation.parentId) continue;
    const parent = sessionKey({ source: row.source, sessionId: row.relation.parentId });
    forks.set(sessionKey(row), parent);
    inherited.set(parent, new Set());
  }
  if (inherited.size) for (const event of history.evidence) inherited.get(sessionKey(event))?.add(event.id);
  const seen = new Map<string, Set<string>>();
  for (const event of history.evidence) {
    const key = sessionKey(event), ref = refs.get(key);
    if (!ref || event.kind === 'metadata') continue;
    if (event.kind !== 'coverage') {
      const ids = seen.get(ref) ?? new Set<string>();
      const parent = forks.get(key);
      if (ids.has(event.id) || parent && inherited.get(parent)?.has(event.id) || !inScope(event.timestamp)) continue;
      ids.add(event.id); seen.set(ref, ids);
    }
    const group = events.get(ref) ?? [];
    group.push(event); events.set(ref, group);
  }
  for (const msg of history.messages) {
    const member = byRef.get(refs.get(sessionKey(msg)) ?? '');
    if (member && msg.timestamp < member.first && inScope(msg.timestamp)) member.first = msg.timestamp;
  }
  for (const event of observations) {
    const member = byRef.get(refs.get(sessionKey(event)) ?? '');
    if (member && event.timestamp < member.first && inScope(event.timestamp)) member.first = event.timestamp;
  }
  const parents = new Map<string, Set<string>>();
  function connect(parent: string, child?: string) {
    if (!child || child === parent) return;
    const incoming = parents.get(child) ?? new Set<string>();
    incoming.add(parent); parents.set(child, incoming);
  }
  for (const row of sessions) {
    const ref = refs.get(sessionKey(row))!, member = byRef.get(ref)!;
    if (member.relation === 'subagent' && row.relation?.parentId) {
      const parent = refs.get(sessionKey({ source: row.source, sessionId: row.relation.parentId }));
      if (parent) connect(parent, ref);
    }
    const group = events.get(ref);
    if (!group) continue;
    const results = new Map(group.filter(e => e.kind === 'tool-result').map(e => [e.id.replace(/^tool-result:/, ''), e]));
    member.complete = group.some(e => e.kind === 'coverage' && e.complete) && !group.some(e => e.kind === 'coverage' && !e.complete);
    if (member.complete) member.retries = member.errors = member.compactions = member.edits = 0;
    for (const e of group) {
      if (e.kind === 'coverage') continue;
      if (e.timestamp < member.first) member.first = e.timestamp;
      if (e.timestamp > member.last) member.last = e.timestamp;
      if (e.kind === 'retry') member.retries = (member.retries ?? 0) + 1;
      if (e.kind === 'error') member.errors = (member.errors ?? 0) + 1;
      if (e.kind === 'compaction') member.compactions = (member.compactions ?? 0) + 1;
      if (e.kind !== 'tool' || !e.operation) continue;
      if (e.edit) member.edits = (member.edits ?? 0) + 1;
      const result = results.get(e.id.replace(/^tool:/, ''));
      const op = result?.operation;
      if (e.operation.commandKind === 'test' && result && op?.exitCode != null) member.tests.push({ at: result.timestamp, passed: op.exitCode === 0 });
      if (e.operation.commandKind === 'commit' && op?.commit && (op.exitCode == null || op.exitCode === 0) && !member.commits.includes(op.commit)) member.commits.push(op.commit);
      const source = e.operation.dispatchSource;
      const sessionId = e.operation.dispatchSessionId ?? op?.dispatchSessionId;
      if (source && source !== row.source && sessionId && !(op?.dispatchSessionId && op.dispatchSessionId !== sessionId)) {
        connect(ref, refs.get(sessionKey({ source, sessionId })));
      }
    }
    member.tests.sort((a, b) => a.at.localeCompare(b.at));
  }

  // Resolve a single owner per member. A second caller or a cycle cannot establish ownership.
  const owners = new Map<string, string>();
  for (const [child, callers] of parents) {
    const m = byRef.get(child)!;
    if (callers.size !== 1) { m.relation = 'conflict'; continue; }
    const [owner] = callers;
    if (assigned.has(child) || assigned.has(owner) || m.relation === 'conflict' || m.relation === 'fork') continue;
    if (m.relation === 'session') m.relation = 'dispatch';
    owners.set(child, owner);
  }
  const roots = new Map<string, string>();
  function root(ref: string) {
    const seen = new Set<string>();
    let current = ref;
    while (owners.has(current) && !roots.has(current)) {
      if (seen.has(current)) {
        for (const key of seen) { byRef.get(key)!.relation = 'conflict'; roots.set(key, key); }
        return ref;
      }
      seen.add(current);
      current = owners.get(current)!;
    }
    const id = roots.get(current) ?? current;
    for (const key of seen) roots.set(key, id);
    return id;
  }
  const groups = new Map<string, TaskMember[]>();
  for (const member of byRef.values()) {
    const id = assigned.get(member.ref)?.id ?? root(member.ref);
    const members = groups.get(id) ?? [];
    members.push(member); groups.set(id, members);
  }
  return [...groups].map(([key, members]) => summarize(key, members, assigned.get(members[0].ref)));
}

export function taskPage(tasks: DevelopmentTask[], filter: TaskFilter) {
  const q = filter.q?.trim().toLowerCase();
  const projectCounts = new Map<string, number>();
  const visible = tasks.filter(task => {
    const matches = !q || [task.review?.name, ...task.review?.commits ?? []].some(field => field?.toLowerCase().includes(q)) ||
      task.members.some(m => [m.title, m.project, m.sessionId, m.source, ...m.models, ...m.commits].some(field => field?.toLowerCase().includes(q)));
    // One task can involve several projects or multiple sessions in the same project.
    const projects = new Set(task.members.map(member => member.project));
    for (const project of projects) projectCounts.set(project, (projectCounts.get(project) ?? 0) + Number(matches));
    return matches && (!filter.project || projects.has(filter.project));
  });
  const metric = (task: DevelopmentTask) => filter.sort === 'tokens' ? task.tokens : filter.sort === 'cost' ? task.costUsd
    : filter.sort === 'duration' ? task.elapsedSeconds : Date.parse(task.last);
  visible.sort((a, b) => (metric(b) ?? -1) - (metric(a) ?? -1) || b.last.localeCompare(a.last) || a.id.localeCompare(b.id));
  const pages = Math.max(1, Math.ceil(visible.length / 12)), page = Math.min(filter.page, pages);
  return { tasks: visible.slice((page - 1) * 12, page * 12), projects: [...projectCounts.keys()].sort(),
    projectCounts: Object.fromEntries(projectCounts), total: visible.length, page, pages };
}
