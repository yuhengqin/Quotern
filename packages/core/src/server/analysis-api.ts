import type { Context, Hono } from 'hono';
import { changeAnalysisNotes, readAnalysisNotes } from '../analysis-notes.js';
import { DataTransactionBusyError } from '../data-transaction.js';
import type { SessionQueryService, SessionRangeQuery } from '../session-query.js';
import type { TaskFilter } from '../task-analysis.js';
import { actionFailure, actionOk, createLocalActionApi } from './local-action-api.js';

export function registerAnalysisApi(parent: Hono, dir: string, ipc: boolean, queries: SessionQueryService,
  readRange: (c: Context) => SessionRangeQuery | null) {
  const { app, token } = createLocalActionApi('X-Quotern-Analysis', ipc);
  app.get('/', async c => {
    const { revision, monthlyUsd } = await readAnalysisNotes(dir);
    return c.json(actionOk({ token, revision, monthlyUsd }));
  });
  app.post('/', async c => {
    let input: unknown;
    try { input = await c.req.json(); }
    catch { return c.json(actionFailure('ANALYSIS_INVALID_CHANGE'), 400); }
    try {
      const { revision, monthlyUsd } = await changeAnalysisNotes(dir, input);
      return c.json(actionOk({ token, revision, monthlyUsd }));
    } catch (error) {
      if (error instanceof DataTransactionBusyError) return c.json(actionFailure('ANALYSIS_BUSY'), 503);
      if (error instanceof Error && error.message === 'ANALYSIS_CONFLICT') return c.json(actionFailure(error.message), 409);
      if (error instanceof Error && ['ANALYSIS_INVALID_CHANGE', 'ANALYSIS_NOTES_FULL'].includes(error.message)) return c.json(actionFailure(error.message), 400);
      throw error;
    }
  });
  parent.route('/functions/tud-analysis-notes', app);

  const { app: usage } = createLocalActionApi('X-Quotern-Analysis', ipc);
  usage.get('/', async c => c.json(actionOk(await queries.subscriptionUsage())));
  parent.route('/functions/tud-subscription-usage', usage);

  const { app: tasks } = createLocalActionApi('X-Quotern-Analysis', ipc);
  tasks.get('/', async c => {
    const params = new URL(c.req.url).searchParams;
    const keys = ['days', 'fromDate', 'toDate', 'fromTime', 'toTime', 'sources', 'project', 'q', 'page', 'sort'];
    const range = readRange(c), page = params.get('page') ?? '1', sort = params.get('sort') ?? 'recent';
    if (!range || [...params.keys()].some(k => !keys.includes(k) || params.getAll(k).length !== 1 || params.get(k)!.length > 1024)
        || !/^[1-9]\d{0,8}$/.test(page) || !['recent', 'cost', 'tokens', 'duration'].includes(sort)
        || params.has('days') && (!/^[1-9]\d{0,2}$/.test(params.get('days')!) || Number(params.get('days')) > 365)) {
      return c.json(actionFailure('INVALID_TASK_QUERY'), 400);
    }
    return c.json(actionOk(await queries.tasks(range, { page: Number(page), sort: sort as TaskFilter['sort'],
      q: params.get('q') ?? undefined, project: params.get('project') ?? undefined })));
  });
  parent.route('/functions/tud-tasks', tasks);
}
