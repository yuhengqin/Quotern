import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTasks, taskPage } from '../src/task-analysis.js';
import type { SessionActivity } from '../src/session-observation.js';
import type { SessionEvidence } from '../src/session-insights.js';
import { operationForCall, operationForResult } from '../src/session-diagnostics.js';
import type { AnalysisNotes } from '../src/analysis-notes.js';

const stamp = '2026-10-16T05:00:00Z';
const session = (source: string, sessionId: string, extra: Partial<SessionActivity> = {}): SessionActivity => ({
  source, sessionId, projectLabel: 'repo', tokens: 10, model: 'model', costUsd: 0.008, costKind: 'estimated',
  billing: { service: 'unknown', mode: 'unknown', accountRef: null, evidence: 'unknown' }, lastActivityAt: stamp,
  context: null, sharePercent: null, ...extra,
});
const notes: AnalysisNotes = { version: 1, revision: 0, tasks: [], monthlyUsd: {} };
const invoke = (id: string, cmd: string): SessionEvidence => ({
  source: 'claude', sessionId: id, id: 'tool:call', kind: 'tool', operation: operationForCall('bash', { cmd }), timestamp: stamp,
});
const link = invoke('main', 'codex exec resume codex12345');
const rows = [session('claude', 'main'), session('codex', 'codex12345', { tokens: 22, costUsd: null }),
  session('codex', 'child', { relation: { parentId: 'codex12345', relationKind: 'subagent', relationConflict: false } })];

test('confirmed dispatch and subagent sum each own contribution once; unknown costs keep the subtotal', () => {
  const evidence: SessionEvidence[] = [link, link, { ...link, id: 'retry:1', kind: 'retry', operation: undefined },
    { ...link, id: 'retry:2', kind: 'retry', timestamp: '2025-10-16T05:00:00Z', operation: undefined }];
  const [task] = buildTasks(rows, { messages: [], evidence }, { fromDate: '2026-10-16' }, notes);
  assert.equal(task.members.length, 3);
  assert.equal(task.tokens, 42);
  assert.equal(task.costUsd, 0.016);
  assert.equal(task.costIncomplete, true);
  assert.equal(task.retries, 1);
  assert.equal(task.errors, null);
  assert.equal(task.elapsedSeconds, null);
  assert.equal(taskPage([task], { q: 'CODEX', page: 3, sort: 'tokens' }).page, 1);
});
test('project counts include matching tasks across pages, once per project even for multiple members', () => {
  const tasks = buildTasks([
    { ...rows[0], projectLabel: 'second', sessionTitle: 'review' }, ...rows.slice(1),
    ...Array.from({ length: 13 }, (_, i) => session('claude', 'task-' + i, { sessionTitle: 'review' })),
    session('claude', 'other', { projectLabel: 'third' }),
  ], { messages: [], evidence: [link] }, {}, notes);
  const result = taskPage(tasks, { project: 'repo', q: 'Review', page: 2, sort: 'tokens' });
  assert.deepEqual(result.projects, ['repo', 'second', 'third']);
  assert.deepEqual(result.projectCounts, { repo: 14, second: 1, third: 0 });
  assert.equal(result.total, 14);
  assert.equal(result.tasks.length, 2);
  const empty = taskPage(tasks, { project: 'third', q: 'Review', page: 1, sort: 'recent' });
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.projectCounts, result.projectCounts);
});
test('ambiguous, inferred, fork and conflict relations cannot silently merge usage', () => {
  const second = session('claude', 'second');
  const result = buildTasks([...rows, second], { messages: [], evidence: [link, { ...link, sessionId: 'second' }] }, {}, notes);
  assert.equal(result.length, 3);
  assert.equal(result.find(t => t.tokens === 32)?.members.find(m => m.sessionId === 'codex12345')?.relation, 'conflict');
  const fork = session('codex', 'fork', { relation: { parentId: 'codex12345', relationKind: 'fork', relationConflict: false } });
  const a = buildTasks([...rows, fork], { messages: [], evidence: [invoke('main', 'codex exec hello')] }, {}, notes);
  assert.equal(a.length, 3);
  assert.equal(a.reduce((n, task) => n + task.tokens!, 0), 52);
});
test('user grouping survives filtering and keeps hidden sessions out of totals', () => {
  const tasks = buildTasks(rows, { messages: [], evidence: [link] }, {}, notes);
  const members = tasks[0].members.map(m => m.ref);
  const review = { name: 'Review', members, id: 'manual', tests: 'passed', acceptance: 'rework', commits: [], rework: 1 } as const;
  const [task] = buildTasks([rows[0]], { messages: [], evidence: [] }, {}, { ...notes, tasks: [{ ...review, commits: [] }] });
  assert.equal(task.review?.members.length, 3);
  assert.equal(task.tokens, 10);
  assert.equal(task.members.length, 1);
});
test('git and test evidence requires a paired call, no command text or output in task response', () => {
  const code = invoke('main', 'git commit -m private-message');
  const run = { ...invoke('main', 'corepack pnpm test'), id: 'tool:run' };
  const [task] = buildTasks([rows[0]], { messages: [], evidence: [code, run,
    { ...code, kind: 'tool-result', id: 'tool-result:call', operation: operationForResult('[main abc1234] private-message') },
    { ...run, kind: 'tool-result', id: 'tool-result:run', operation: operationForResult({ exit_code: 1, stdout: 'private-output' }) },
  ] }, {}, notes);
  assert.deepEqual(task.members[0].commits, ['abc1234']);
  assert.deepEqual(task.members[0].tests, [{ at: stamp, passed: false }]);
  assert.ok(!JSON.stringify(task).includes('private'));
  assert.equal(invoke('main', 'npm test || true').operation?.commandKind, undefined);
});

test('copied fork events stay with the original and malformed command output is not an exit status', () => {
  const fork = session('codex', 'fork', { relation: { parentId: 'codex12345', relationKind: 'fork', relationConflict: false } });
  const retry: SessionEvidence = { kind: 'retry', source: 'codex', sessionId: 'codex12345', timestamp: stamp, id: 'retry:id' };
  const tasks = buildTasks([rows[1], fork], { messages: [], evidence: [
    { ...retry, sessionId: 'fork' }, retry, { ...retry, sessionId: 'fork', id: 'retry:new' },
  ] }, {}, notes);
  assert.deepEqual(tasks.map(task => task.retries), [1, 1]);
  assert.equal(operationForResult('stdout\nWall time: 1\nProcess exited with code 0').exitCode, undefined);
  assert.equal(operationForResult('Chunk ID: a\nWall time: 1\nProcess exited with code 1\nOutput:').exitCode, 1);
});
