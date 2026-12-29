import assert from 'node:assert/strict';
import test from 'node:test';
import { rollingDayRange } from 'quotern-core/dashboard-range';
import { insightRangeControl, selectInsightRange, insightQuery } from './insight-range.ts';
import { parsePerformanceSearch, performanceQuery } from './performance-page.ts';
import { parseSessionPageSearch } from './session-page.ts';
import { parseTaskSearch, taskQuery } from './task-page.ts';

const window1 = rollingDayRange(new Date('2026-10-09T02:00:00Z'));
const window2 = rollingDayRange(new Date('2026-10-09T02:01:00Z'));
const params = (query: string) => new URL(query, 'http://local').searchParams;

test('today, an inherited snapshot and a live 1D have separate query scopes', () => {
  const today = parseTaskSearch({ days: 1, project: 'alpha', sort: 'cost' });
  assert.equal(insightRangeControl(today).value, 'today');
  const inherited = parseTaskSearch({ ...today, period: window1 });
  assert.equal(insightRangeControl(inherited).value, 'last-24-hours');
  const live = parseTaskSearch({ ...inherited, ...selectInsightRange('last-24-hours') });
  assert.equal(live.period, undefined);
  assert.equal(live.range, 'last-24-hours');
  assert.deepEqual(parseSessionPageSearch({ taskReturn: live }).taskReturn, live);
  const first = insightQuery(live, window1, taskQuery);
  const later = insightQuery(live, window2, taskQuery);
  assert.equal(first.key, later.key);
  assert.equal(params(later.query).get('toTime'), window2.toTime);
  assert.equal(params(later.query).get('sort'), 'cost');
  assert.equal(params(later.query).get('project'), 'alpha');
  assert.notEqual(first.key, insightQuery(inherited, null, taskQuery).key);
  const reset = parseTaskSearch({ ...live, ...selectInsightRange('today') });
  assert.deepEqual(reset, today);
  assert.notEqual(first.key, insightQuery(reset, null, taskQuery).key);
  assert.equal(params(taskQuery(reset)).has('fromTime'), false);
});

test('performance samples and comparison use identical bounds across custom dates and presets', () => {
  const live = parsePerformanceSearch({ ...selectInsightRange('last-24-hours'), compare: ['m'], sample: 'm' });
  const report = insightQuery(live, window1, performanceQuery);
  const samples = insightQuery(live, window1, search => performanceQuery(search, true));
  assert.equal(params(report.query).get('fromTime'), window1.fromTime);
  assert.equal(params(samples.query).get('fromTime'), window1.fromTime);
  assert.equal(params(samples.query).get('model'), 'm');
  const period = { start: '2026-10-04', end: '2026-10-07' };
  const custom = parsePerformanceSearch({ ...live, period });
  assert.deepEqual(insightRangeControl(custom).customRange, period);
  assert.deepEqual(parseSessionPageSearch({ performanceReturn: custom }).performanceReturn, custom);
  const dates = params(performanceQuery(custom));
  assert.equal(dates.get('fromDate'), period.start);
  assert.equal(dates.get('toDate'), period.end);
  assert.equal(dates.has('fromTime'), false);
  for (const days of [7, 30, 90] as const) {
    const next = parsePerformanceSearch({ ...custom, ...selectInsightRange(`last-${days}-days`) });
    assert.equal(next.period, undefined);
    assert.equal(next.days, days);
    assert.equal(insightRangeControl(next).value, `last-${days}-days`);
    assert.deepEqual(next.compare, ['m']);
  }
  assert.equal(parsePerformanceSearch({ range: 'invalid' }).range, undefined);
});
