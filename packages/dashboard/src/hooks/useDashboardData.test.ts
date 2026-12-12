import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import { addLocalDays, localDateNow } from 'quotern-core/timezone';
import { buildDashboardDataFromDataset, withClippedTodayHourly } from '../lib/dashboard-data.ts';
import type { UsageDataset } from '../lib/api.ts';
import { stabilizeDashboardData } from '../lib/stabilize-dashboard-data.ts';

const shared = ts.transpileModule(readFileSync(new URL('../../../dashboard-shared/src/use-dashboard-data.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function withSharedHook(context: Record<string, unknown>) {
  const exports = {};
  runInNewContext(shared, { ...context, exports });
  const require = context.require as (name: string) => unknown;
  return { ...context, require: (name: string) => name === '@quotern/dashboard-shared/use-dashboard-data' ? exports : require(name) };
}

// Execute both real hooks with controllable effects and requests. No browser or
// real runtime/data directory is involved in these lifecycle regressions.
for (const file of [
  new URL('./useDashboardData.ts', import.meta.url),
  new URL('../../../../apps/desktop/src/renderer/hooks/useDashboardData.ts', import.meta.url),
]) {
  const refreshImport = file.pathname.includes('/apps/desktop/')
    ? '../../../../../packages/dashboard/src/lib/dashboard-refresh' : '../lib/dashboard-refresh';
  for (const warmB of [false, true]) {
    test(`${file.pathname} (B cached: ${warmB}): cached A → pending B → A restores idle and polling${warmB ? '' : ', then same-range refresh updates data'}`, async () => {
      const slots: unknown[] = [];
      let cursor = 0;
      const effects: Array<() => void | (() => void)> = [];
      const listeners = new Map<string, () => void>();
      const timers = new Map<number, () => void>();
      let timerId = 0;
      const empty = {};
      let revision = 0;
      let calls = 0;
      let resolvePending!: (value: unknown) => void;
      let pending = false;
      const today = localDateNow();
      let dataset: UsageDataset = {
        summary: { totalTokens: 350, totalCostUsd: 0.001, todayTokens: 50, todayCostUsd: 0, statsSince: '2026-01-01', bySource: [] },
        dailyRows: [
          { date: addLocalDays(today, -2), tokens: 100, costUsd: 0.001, models: {} },
          { date: addLocalDays(today, -1), tokens: 200, costUsd: 0, models: {} },
          { date: today, tokens: 50, costUsd: 0, models: {} },
        ],
        hourlyRows: [], modelRows: [],
        projectRows: [{ project: 'first', tokens: 350, costUsd: 0.001, pct: 100, models: [] }],
        syncStatus: null,
      };
      const fetchDataset = () => {
        calls++;
        return pending ? new Promise((resolve) => { resolvePending = resolve; }) : Promise.resolve(dataset);
      };
      const react = {
        startTransition: (fn: () => void) => fn(),
        useCallback: (fn: unknown) => fn,
        useRef: (initial: unknown) => {
          const index = cursor++;
          return (slots[index] ??= { current: initial });
        },
        useState: (initial: unknown) => {
          const index = cursor++;
          if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
          return [slots[index], (value: unknown) => {
            slots[index] = typeof value === 'function' ? value(slots[index]) : value;
            if (index === 0) revision++;
          }];
        },
        useEffect: (fn: () => void | (() => void)) => effects.push(fn),
      };
      const modules: Record<string, unknown> = {
        react,
        '../lib/demo-runtime.ts': {
          dashboardNow: () => new Date(),
          isDemoMode: () => false,
        },
        '@/lib/dashboard-date-range': {
          dashboardRangeCacheKey: (range: number) => `last:${range}`,
          dashboardRangeKey: (range: number) => `last:${range}`,
          dateRangeLookback: () => 0,
        },
        'quotern-core/dashboard-range': {
          dashboardRangeCacheKey: (range: number) => `last:${range}`,
          dashboardRangeKey: (range: number) => `last:${range}`,
          dateRangeLookback: () => 0,
          resolveDashboardFetchDays: (range: number) => ({ dailyDays: 365, hourlyDays: range, breakdownDays: range }),
        },
        'quotern-core/range-query-cache': {
          rememberRangeValue: (cache: Map<string, unknown>, key: string, value: unknown) => cache.set(key, value),
        },
        [refreshImport]: {
          subscribeAutomaticRefresh: (fn: () => void, opts?: { onFocus?: () => void }) => {
            listeners.set('poll', fn);
            listeners.set('focus', opts?.onFocus ?? fn);
            return () => {};
          },
        },
        '@/lib/api': {
          isCliBackend: () => true,
          ensureLocalRange: async () => {},
          fetchUsageDataset: fetchDataset,
          fetchSyncStatus: async () => ({ lastSyncAt: 'changed' }),
        },
        '@/lib/dashboard-data': {
          withClippedTodayHourly,
          buildDashboardDataFromDataset: (value: UsageDataset, range: number) => ({ ...buildDashboardDataFromDataset(value, range), range }),
        },
        '@/lib/dashboard-fetch-days': {
          resolveDashboardFetchDays: (range: number) => ({ dailyDays: 365, hourlyDays: range, breakdownDays: range }),
        },
        '@/lib/dashboard-mock-data': { emptyDashboardData: empty },
        '@/lib/env': { isMockDataEnabled: () => false },
        '../lib/stabilize-dashboard-data.ts': { stabilizeDashboardData },
        '../../../../../packages/dashboard/src/lib/stabilize-dashboard-data': { stabilizeDashboardData },
      };
      const exports: Record<string, (range: number) => { refreshing: boolean; loading: boolean; data: { range?: number } }> = {};
      runInNewContext(ts.transpileModule(readFileSync(file, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText, withSharedHook({
        exports,
        require: (name: string) => {
          if (!(name in modules)) throw new Error(`Unexpected dependency ${name}`);
          return modules[name];
        },
        setTimeout: (fn: () => void) => { timers.set(++timerId, fn); return timerId; },
        clearTimeout: (id: number) => timers.delete(id),
        document: {
          visibilityState: 'visible',
        },
      }));
      let cleanup: (() => void) | void = undefined;
      const render = (range: number, commit = true) => {
        cursor = 0;
        effects.length = 0;
        const result = exports.useDashboardData(range);
        if (commit) {
          cleanup?.();
          cleanup = effects[0]();
        }
        return result;
      };
      const flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
      const runTimers = async () => {
        const callbacks = [...timers.values()];
        timers.clear();
        callbacks.forEach((fn) => fn());
        await flush();
      };
      render(90);
      effects[1]();
      await runTimers();
      assert.equal(render(90, false).data.range, 90);
      if (warmB) {
        render(7);
        await runTimers();
        render(90);
        await runTimers();
      }
      pending = true;
      render(7);
      await runTimers();
      assert.equal(render(7, false).refreshing, !warmB);
      render(90);
      await flush();
      assert.equal(render(90, false).refreshing, false);
      resolvePending(dataset);
      pending = false;
      await flush();
      assert.equal(render(90, false).data.range, 90);
      assert.equal(render(90, false).loading, false);
      const beforePoll = revision;
      listeners.get('poll')!();
      await flush();
      assert.ok(revision > beforePoll, 'poll must be able to refresh again');
      const before = calls;
      render(7);
      render(30);
      render(90);
      await runTimers();
      assert.equal(calls, before, 'cancel superseded tab timers before issuing requests');
      if (!warmB) {
        const first = render(90, false).data as ReturnType<typeof buildDashboardDataFromDataset> & { range: number };
        dataset = structuredClone(dataset);
        dataset.dailyRows[0].tokens = 120;
        dataset.dailyRows[1].tokens = 180;
        const refresh = async () => {
          const beforeRefresh = calls;
          (render(90, false) as ReturnType<typeof exports.useDashboardData> & { reload: () => void }).reload();
          render(90);
          await runTimers();
          assert.equal(calls, beforeRefresh + 1, 'refresh must issue a complete request');
          return render(90, false).data as typeof first;
        };
        const updated = await refresh();
        assert.equal(updated.rangeDailyUsage[0].totalTokens, 120);
        assert.equal(updated.rangeDailyUsage[1].totalTokens, 180);
        assert.strictEqual(updated.modelRows, first.modelRows);
        assert.strictEqual(updated.projectModelUsage, first.projectModelUsage);
        dataset = structuredClone(dataset);
        dataset.projectRows[0].project = 'second';
        const projectUpdate = await refresh();
        assert.equal(projectUpdate.projectModelUsage[0].project, 'second');
        assert.strictEqual(projectUpdate.rangeDailyUsage, updated.rangeDailyUsage);
        dataset = structuredClone(dataset);
        dataset.dailyRows[0].costUsd = 0.002;
        dataset.summary.totalCostUsd = 0.002;
        dataset.projectRows[0].costUsd = 0.002;
        const priceUpdate = await refresh();
        assert.equal(priceUpdate.rangeDailyUsage[0].costUsd, 0.002);
        assert.equal(priceUpdate.projectModelUsage[0].costUsd, 0.002);
        assert.strictEqual(priceUpdate.modelRows, projectUpdate.modelRows);
        dataset = structuredClone(dataset);
        assert.strictEqual(await refresh(), priceUpdate, 'unchanged refresh retains the data reference');
        dataset = structuredClone(dataset);
        dataset.dailyRows[0].tokens = 125;
        dataset.dailyRows[1].tokens = 175;
        render(7);
        await runTimers();
        assert.equal((render(7, false).data as typeof first).rangeDailyUsage[0].totalTokens, 125);
        const beforeFocus = revision;
        listeners.get('focus')!();
        await flush();
        assert.ok(revision > beforeFocus, 'returning to the dashboard revalidates its reading');
      }
    });
  }

  test(`${file.pathname}: enabled=false skips ensureLocalRange, dataset fetch, and polling`, async () => {
    const slots: unknown[] = [];
    let cursor = 0;
    const effects: Array<() => void | (() => void)> = [];
    const timers: Array<() => void> = [];
    let ensureCalls = 0;
    let fetchCalls = 0;
    let pollSubscribes = 0;
    const empty = {};
    const react = {
      startTransition: (fn: () => void) => fn(),
      useCallback: (fn: unknown) => fn,
      useRef: (initial: unknown) => {
        const index = cursor++;
        return (slots[index] ??= { current: initial });
      },
      useState: (initial: unknown) => {
        const index = cursor++;
        if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
        return [slots[index], (value: unknown) => {
          slots[index] = typeof value === 'function' ? value(slots[index]) : value;
        }];
      },
      useEffect: (fn: () => void | (() => void)) => effects.push(fn),
    };
    const modules: Record<string, unknown> = {
      react,
      '../lib/demo-runtime.ts': { dashboardNow: () => new Date(), isDemoMode: () => false },
      '@/lib/dashboard-date-range': { dashboardRangeCacheKey: (r: number) => `last:${r}`, dashboardRangeKey: (r: number) => `last:${r}`, dateRangeLookback: () => 0 },
      'quotern-core/dashboard-range': { dashboardRangeCacheKey: (r: number) => `last:${r}`, dashboardRangeKey: (r: number) => `last:${r}`, dateRangeLookback: () => 0, resolveDashboardFetchDays: (range: number) => ({ dailyDays: 365, hourlyDays: range, breakdownDays: range }) },
      'quotern-core/range-query-cache': { rememberRangeValue: () => {} },
      [refreshImport]: { subscribeAutomaticRefresh: () => { pollSubscribes++; return () => {}; } },
      '@/lib/api': {
        isCliBackend: () => true,
        ensureLocalRange: async () => { ensureCalls++; },
        fetchUsageDataset: async () => { fetchCalls++; return { dailyRows: [{}], syncStatus: { lastSyncAt: 'x' } }; },
        fetchSyncStatus: async () => ({ lastSyncAt: 'x' }),
      },
      '@/lib/dashboard-data': { withClippedTodayHourly: (v: unknown) => v, buildDashboardDataFromDataset: (_: unknown, range: number) => ({ range }) },
      '@/lib/dashboard-fetch-days': { resolveDashboardFetchDays: (range: number) => ({ dailyDays: 365, hourlyDays: range, breakdownDays: range }) },
      '@/lib/dashboard-mock-data': { emptyDashboardData: empty },
      '@/lib/env': { isMockDataEnabled: () => false },
      '../lib/stabilize-dashboard-data.ts': { stabilizeDashboardData },
      '../../../../../packages/dashboard/src/lib/stabilize-dashboard-data': { stabilizeDashboardData },
    };
    const exports: Record<string, (range: number, selectedDate: null, dateRange: null, opts: { enabled: boolean }) => { loading: boolean; refreshing: boolean }> = {};
    runInNewContext(ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText, withSharedHook({
      exports,
      require: (name: string) => {
        if (!(name in modules)) throw new Error(`Unexpected dependency ${name}`);
        return modules[name];
      },
      setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; },
      clearTimeout: () => {},
      document: { visibilityState: 'visible' },
    }));

    const render = (enabled: boolean) => {
      cursor = 0;
      effects.length = 0;
      const result = exports.useDashboardData(7, null, null, { enabled });
      effects[0]?.();
      effects[1]?.();
      return result;
    };

    const disabledState = render(false);
    for (const fn of timers.splice(0)) fn();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assert.equal(disabledState.loading, false);
    assert.equal(disabledState.refreshing, false);
    assert.equal(ensureCalls, 0);
    assert.equal(fetchCalls, 0);
    assert.equal(pollSubscribes, 0);

    render(true);
    for (const fn of timers.splice(0)) fn();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assert.equal(ensureCalls, 1);
    assert.equal(fetchCalls, 1);
    assert.equal(pollSubscribes, 1);
  });
}
