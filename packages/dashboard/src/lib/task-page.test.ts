import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskSearch, parseTaskSearch, taskQuery } from './task-page.ts';
import { createSessionDetailSearch, parseSessionPageSearch } from './session-page.ts';

test('task navigation preserves the dashboard time window, selected agents and the expanded row on return', () => {
  const period = { start: '2026-10-01', end: '2026-10-02', fromTime: '2026-10-01T05:00:00Z', toTime: '2026-10-02T05:00:00Z' };
  const initial = createTaskSearch({ days: 1, dateRange: period, selectedDate: null, sources: ['codex', 'claude'] });
  const taskReturn = parseTaskSearch({ ...initial, q: 'dev & test', project: 'group/alpha', sort: 'duration', open: 'row', page: 3 });
  const params = new URL(taskQuery(taskReturn), 'http://localhost').searchParams;
  assert.equal(params.get('sources'), 'codex,claude');
  assert.equal(params.get('q'), 'dev & test');
  assert.equal(params.get('fromTime'), period.fromTime);
  assert.equal(params.has('fromDate'), false);
  assert.equal(params.has('open'), false);
  const target = createSessionDetailSearch({ source: 'claude', sessionId: 'example' },
    { kind: 'selected', fromDate: period.start, toDate: period.end, fromTime: period.fromTime, toTime: period.toTime });
  const detail = parseSessionPageSearch({ ...target, taskReturn });
  assert.deepEqual(detail.taskReturn, taskReturn);
  assert.equal(detail.sessionPeriod, 'selected');
  assert.equal(detail.toTime, period.toTime);
});

test('selected dates override ranges and malformed filters do not enter requests', () => {
  const search = createTaskSearch({ days: 7, selectedDate: '2026-10-03', dateRange: null, sources: [] });
  const validated = parseTaskSearch({ ...search, page: 0, sort: 'other', q: ['no'], open: {} });
  const params = new URL(taskQuery(validated), 'http://localhost').searchParams;
  assert.equal(params.get('fromDate'), '2026-10-03');
  assert.equal(params.get('toDate'), '2026-10-03');
  assert.equal(params.get('page'), '1');
  assert.equal(params.get('sort'), 'recent');
  assert.equal(params.has('q'), false);
  assert.equal(params.has('sources'), false);
  assert.equal(validated.open, undefined);
});
