import assert from 'node:assert/strict';
import test from 'node:test';
import { agentSelection, clearPageFilters, modelFilterOptions, projectFilterOptions, selectFilterTime, type FilterTime } from './page-filters.ts';
import { insightFilterPatch, insightRangeControl } from './insight-range.ts';
import { createSessionPageSearch, parseSessionPageSearch, selectSessionPageRange, sessionTimeRangeControl } from './session-page.ts';
import { createTaskSearch, parseTaskSearch, taskQuery } from './task-page.ts';
import { createPerformanceSearch, parsePerformanceSearch, performanceQuery } from './performance-page.ts';

const custom = { start: '2026-11-07', end: '2026-11-09' };
const range = { value: 'last-30-days', customRange: null } satisfies FilterTime;

test('all project menus rank by complete counts, then by name without changing the response', () => {
  const values = Object.freeze(['Beta', 'Alpha', 'Zeta', 'Empty']);
  const counts = { Beta: 3, Alpha: 3, Zeta: 15, Empty: 0 };
  const expected = [
    { value: 'Zeta', count: 15 }, { value: 'Alpha', count: 3 }, { value: 'Beta', count: 3 }, { value: 'Empty', count: 0 },
  ];
  assert.deepEqual(projectFilterOptions(values, 'Beta', counts), expected);
  const sessions = Object.freeze([...expected].reverse());
  assert.deepEqual(projectFilterOptions(sessions, 'Alpha'), expected);
});

test('legacy menus retain missing selections without inventing counts or merging distinct raw paths', () => {
  const values = ['/b/app', '/a/app', '/b/app', 'constructor'];
  const items = projectFilterOptions(values, 'retained');
  assert.deepEqual(items.map(item => item.value), ['/a/app', '/b/app', 'constructor', 'retained']);
  assert.ok(items.every(item => item.count === undefined));
  assert.deepEqual(projectFilterOptions([], 'retained', {}), [{ value: 'retained', count: 0 }]);
  assert.deepEqual(modelFilterOptions(['model-z', 'model-a', 'model-z'], 'model-b'), ['model-a', 'model-b', 'model-z']);
});

test('clearing a custom range restores the previous shortcut on every page, even after editing and reloading', () => {
  for (const preset of ['today', 'last-24-hours', 'last-7-days', 'last-30-days', 'last-90-days'] as const) {
    const inherited = { preset, days: 3, selectedDate: null, dateRange: custom, sources: ['codex', 'claude'] };
    let session = createSessionPageSearch(inherited);
    let task = createTaskSearch(inherited);
    let perf = createPerformanceSearch(inherited);
    let time = selectFilterTime({ value: preset, customRange: null }, custom);
    for (const next of [{ start: '2026-11-03', end: '2026-11-09' }, custom, preset]) {
      for (const actual of [sessionTimeRangeControl(session), insightRangeControl(task), insightRangeControl(perf)]) {
        assert.deepEqual(actual, time);
      }
      time = selectFilterTime(time, next);
      session = parseSessionPageSearch(JSON.parse(JSON.stringify(selectSessionPageRange(session, next))));
      const patch = insightFilterPatch({ time });
      task = parseTaskSearch(JSON.parse(JSON.stringify({ ...task, ...patch })));
      perf = parsePerformanceSearch(JSON.parse(JSON.stringify({ ...perf, ...patch })));
    }
    assert.deepEqual(time, { value: preset, customRange: null });
    assert.deepEqual(sessionTimeRangeControl(session), time);
    assert.deepEqual(insightRangeControl(task), time);
    assert.deepEqual(insightRangeControl(perf), time);
    assert.equal(session.fromTime, undefined);
    assert.equal(session.start, undefined);
    assert.equal(task.period, undefined);
    assert.equal(perf.period, undefined);
  }
});

test('agent menus support all, additive selection and removal without confusing all with a provider', () => {
  const available = ['codex', 'claude'];
  assert.deepEqual(agentSelection(['all', 'codex'], [], available), ['codex']);
  assert.deepEqual(agentSelection(available, ['codex'], available), available);
  assert.deepEqual(agentSelection(['claude'], available, available), ['claude']);
  assert.deepEqual(agentSelection(['claude', 'all'], ['claude'], available), []);
  assert.deepEqual(agentSelection([], ['claude'], available), []);
  assert.equal(parsePerformanceSearch({ source: 'codex,,claude,codex' }).source, 'codex,claude');
});

test('clearing all conditions in one patch retains dates, grouping, sort and model comparison', () => {
  const conditions = { time: range, sources: ['codex', 'claude'], project: 'ab', model: 'm', q: 'search' };
  const cleared = clearPageFilters(conditions);
  assert.deepEqual({ ...conditions, ...cleared }, { time: range, sources: [], project: '', model: '', q: '' });
  const search = { ...insightFilterPatch(conditions), compare: ['m'], groupBy: 'project', sort: 'cost' };
  const asQuery = (path: string) => new URL(path, 'http://local').searchParams;
  const perf = asQuery(performanceQuery(parsePerformanceSearch(search)));
  assert.equal(perf.get('sources'), 'codex,claude');
  const reset = { ...search, ...insightFilterPatch(cleared) };
  const after = asQuery(performanceQuery(parsePerformanceSearch(reset)));
  assert.equal(after.has('sources'), false);
  assert.equal(after.get('days'), '30');
  assert.equal(after.get('groupBy'), 'project');
  assert.equal(after.get('compareModels'), '["m"]');
  const task = asQuery(taskQuery(parseTaskSearch(reset)));
  assert.equal(task.get('sort'), 'cost');
  for (const key of ['q', 'sources', 'project']) assert.equal(task.has(key), false);
});
