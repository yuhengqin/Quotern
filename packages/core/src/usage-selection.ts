import { normalizeProjectName } from './project-label.js';
import { normalizeSyncSource } from './sync/sources.js';
import { DEFAULT_STATS_TIMEZONE, isCalendarDate, localDateAndHour, localDateDaysAgo, localDateNow, type LocalDateHour } from './timezone.js';
import type { QueueBucket } from './types.js';
import { inTimeBounds, validTimeBounds, type UsageBounds } from './usage-window.js';

export interface UsageSelectionQuery extends UsageBounds {
  days?: number;
  sources?: readonly string[];
  model?: string;
  project?: string;
}

export interface UsageReportContext {
  collectSince: string;
  lastSyncAt?: string | null;
  snapshot?: 'persisted' | 'runtime';
  now?: Date;
}

export interface UsageScope {
  timeZone: string;
  fromDate: string;
  toDate: string;
  fromTime?: string;
  toTime?: string;
  filters: { sources: string[]; model: string | null; project: string | null };
  coverage: {
    collectSince: string;
    fromDate: string;
    toDate: string;
    limited: boolean;
    snapshot: 'persisted' | 'runtime';
    lastSyncAt: string | null;
    readAt: string;
    invalidRows: number;
  };
}

function validBucket(row: QueueBucket): boolean {
  return !!row && typeof row.source === 'string' && typeof row.model === 'string' && typeof row.project === 'string'
    && Number.isFinite(Date.parse(row.hour_start))
    && [row.input_tokens, row.output_tokens, row.cached_input_tokens, row.cache_creation_input_tokens, row.reasoning_output_tokens ?? 0, row.conversation_count ?? 0]
      .every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0);
}

// BucketStore publishes a new frozen array on every change. Keep only the
// selection metadata here: prices, filters and moving windows are live inputs.
interface UsageIndex {
  days: Map<string, number[]>;
  hours: Map<string, LocalDateHour>;
  invalidRows: number;
}
const indexes = new WeakMap<readonly QueueBucket[], UsageIndex>();

function usageIndex(rows: readonly QueueBucket[]): UsageIndex {
  const cached = indexes.get(rows);
  if (cached) return cached;
  const index: UsageIndex = { days: new Map(), hours: new Map(), invalidRows: 0 };
  rows.forEach((row, position) => {
    if (!validBucket(row)) { index.invalidRows++; return; }
    let local = index.hours.get(row.hour_start);
    if (!local) {
      local = localDateAndHour(row.hour_start);
      index.hours.set(row.hour_start, local);
    }
    const day = index.days.get(local.date);
    if (day) day.push(position);
    else index.days.set(local.date, [position]);
  });
  indexes.set(rows, index);
  return index;
}

/** Select once for every projection so coverage and the visible totals agree. */
export function selectUsageBuckets(rows: readonly QueueBucket[], query: UsageSelectionQuery, context: UsageReportContext) {
  const now = context.now ?? new Date();
  if (!Number.isFinite(Date.parse(context.collectSince))) throw new Error('本地配置的采集起点无效');
  if (query.days !== undefined && (!Number.isInteger(query.days) || query.days < 1 || query.days > 3660)) throw new Error('days 必须是 1 到 3660 的整数');
  const explicitRange = query.fromDate !== undefined || query.toDate !== undefined;
  const timeRange = query.fromTime !== undefined || query.toTime !== undefined;
  if (timeRange && (explicitRange || query.days !== undefined || !validTimeBounds(query))) throw new Error('时间须同时提供有效的 fromTime/toTime，且不能同时指定日期或 days');
  if (explicitRange && (query.days !== undefined || !isCalendarDate(query.fromDate) || !isCalendarDate(query.toDate))) {
    throw new Error('日期须同时提供有效的 fromDate/toDate，且不能同时指定 days');
  }
  const fromDate = query.fromTime ? localDateAndHour(query.fromTime).date : query.fromDate ?? localDateDaysAgo(query.days ?? 7, DEFAULT_STATS_TIMEZONE, now);
  const toDate = query.toTime ? localDateAndHour(new Date(Date.parse(query.toTime) - 1)).date : query.toDate ?? localDateNow(DEFAULT_STATS_TIMEZONE, now);
  if (fromDate > toDate || toDate > localDateNow(DEFAULT_STATS_TIMEZONE, now)) throw new Error('日期范围无效或晚于今天');
  const sources = [...new Set((query.sources ?? []).map((source) => {
    const normalized = normalizeSyncSource(source);
    if (!source.trim() || normalized === null) throw new Error(`未知的数据源: ${source}`);
    return normalized;
  }))];
  if (sources.includes(undefined) && sources.length > 1) throw new Error('all 不能与其他数据源同时使用');
  const selectedSources: string[] = sources.filter((source) => source !== undefined);
  const model = query.model?.trim() ?? null;
  const project = query.project === undefined ? null : normalizeProjectName(query.project.trim());
  if (query.model !== undefined && !model || query.project !== undefined && !query.project.trim()) throw new Error('模型和项目筛选不能为空');
  const floorDate = localDateAndHour(context.collectSince).date;
  const effectiveFrom = floorDate > fromDate ? floorDate : fromDate;
  const index = context.snapshot === 'runtime' && Object.isFrozen(rows) ? usageIndex(rows) : undefined;
  const hourOf = (stamp: string) => index?.hours.get(stamp) ?? localDateAndHour(stamp);
  const matches = (row: QueueBucket) => (!timeRange || inTimeBounds(row.hour_start, query))
    && (!selectedSources.length || selectedSources.includes(row.source))
    && (!model || row.model === model)
    && (!project || normalizeProjectName(row.project || 'unknown') === project);
  let invalidRows = index?.invalidRows ?? 0;
  let selected: QueueBucket[];
  if (index) {
    const positions: number[] = [];
    for (const [date, day] of index.days) {
      if (date >= effectiveFrom && date <= toDate) for (const position of day) positions.push(position);
    }
    // Imports and replacements can interleave days. Preserve the original
    // ordering for cost sums, evidence and ties in the report.
    positions.sort((a, b) => a - b);
    selected = positions.map(position => rows[position]).filter(matches);
  } else {
    selected = rows.filter(row => {
      if (!validBucket(row)) { invalidRows++; return false; }
      const date = hourOf(row.hour_start).date;
      return date >= effectiveFrom && date <= toDate && matches(row);
    });
  }
  const scope: UsageScope = {
    timeZone: DEFAULT_STATS_TIMEZONE, fromDate, toDate,
    ...(timeRange ? { fromTime: query.fromTime, toTime: query.toTime } : {}),
    filters: { sources: selectedSources, model, project },
    coverage: {
      collectSince: context.collectSince, fromDate: effectiveFrom, toDate,
      limited: Date.parse(context.collectSince) > Date.parse(query.fromTime ?? `${fromDate}T00:00:00+08:00`),
      snapshot: context.snapshot ?? 'runtime', lastSyncAt: context.lastSyncAt ?? null, readAt: now.toISOString(), invalidRows,
    },
  };
  return { selected, scope, now, hourOf };
}
