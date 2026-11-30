import type { QueueBucket } from './types.js';
import type { UsageReportQuery } from './usage-report.js';
import { selectUsageBuckets, type UsageReportContext, type UsageScope } from './usage-selection.js';
import { addLocalDays, localDateAndHour } from './timezone.js';
import { explainRowCost, roundCostUsd, type RowCostExplanation } from './pricing/index.js';

export type TrendGranularity = 'hourly' | 'daily' | 'weekly' | 'monthly';
export interface UsageTrendValue {
  tokens: number; costUsd: number | null; knownCostUsd: number; unpricedTokens: number;
  inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number;
}
export interface UsageTrendPoint extends UsageTrendValue {
  key: string; fromDate: string; toDate: string; models: Record<string, UsageTrendValue>;
}
export interface UsageTrend {
  granularity: TrendGranularity; fromDate: string; toDate: string; timeZone: string;
  coverage: UsageScope['coverage']; models: string[]; points: UsageTrendPoint[];
}
const empty = (): UsageTrendValue => ({ tokens: 0, costUsd: 0, knownCostUsd: 0, unpricedTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });
function keyFor(date: string, hour: number, grain: TrendGranularity): string {
  if (grain === 'hourly') return `${date}T${String(hour).padStart(2, '0')}`;
  if (grain === 'monthly') return date.slice(0, 7);
  if (grain === 'weekly') return addLocalDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
  return date;
}
function add(value: UsageTrendValue, row: QueueBucket, cost: RowCostExplanation) {
  value.tokens += cost.tokens; value.knownCostUsd += cost.costUsd ?? 0; value.unpricedTokens += cost.unpricedTokens;
  value.inputTokens += row.input_tokens ?? 0; value.outputTokens += row.output_tokens ?? 0;
  value.cacheReadTokens += row.cached_input_tokens ?? 0; value.cacheWriteTokens += row.cache_creation_input_tokens ?? 0;
  value.reasoningTokens += row.reasoning_output_tokens ?? 0;
}
const finish = (v: UsageTrendValue) => { v.knownCostUsd = roundCostUsd(v.knownCostUsd); v.costUsd = v.unpricedTokens ? null : v.knownCostUsd; };

/** Accurate time × model projection. Its dimensions never infer costs from token shares. */
export function aggregateUsageTrend(rows: readonly QueueBucket[], query: UsageReportQuery & { granularity?: TrendGranularity }, context: UsageReportContext): UsageTrend {
  const granularity = query.granularity ?? 'daily';
  if (!['hourly', 'daily', 'weekly', 'monthly'].includes(granularity)) throw new Error('INVALID_GRANULARITY');
  const { selected, scope, now } = selectUsageBuckets(rows, query, context);
  const { fromDate, toDate } = scope.coverage;
  // A bounded chart payload even when the CLI report allows a much wider range.
  if ((Date.parse(`${toDate}T00:00Z`) - Date.parse(`${fromDate}T00:00Z`)) / 86400000 > 366) throw new Error('TREND_RANGE_TOO_LARGE');
  const today = localDateAndHour(now);
  const points = new Map<string, UsageTrendPoint>();
  for (let date = fromDate; date <= toDate; date = addLocalDays(date, 1)) {
    const lastHour = granularity === 'hourly' ? date === today.date ? today.hour : 23 : 0;
    for (let hour = 0; hour <= lastHour; hour++) {
      if (granularity === 'hourly' && query.fromTime && query.toTime) {
        const start = localDateAndHour(query.fromTime), end = localDateAndHour(new Date(Date.parse(query.toTime) - 1));
        if (date === start.date && hour < start.hour || date === end.date && hour > end.hour) continue;
      }
      const key = keyFor(date, hour, granularity);
      const previous = points.get(key);
      if (previous) previous.toDate = date;
      else points.set(key, { ...empty(), key, fromDate: date, toDate: date, models: Object.create(null) });
    }
  }
  const modelTotals = new Map<string, number>();
  for (const row of selected) {
    const { date, hour } = localDateAndHour(row.hour_start);
    const point = points.get(keyFor(date, hour, granularity));
    if (!point) continue;
    const model = point.models[row.model] ??= empty();
    const cost = explainRowCost(row);
    add(point, row, cost);
    add(model, row, cost);
    modelTotals.set(row.model, (modelTotals.get(row.model) ?? 0) + (cost.costUsd ?? 0));
  }
  for (const point of points.values()) { finish(point); Object.values(point.models).forEach(finish); }
  return { granularity, fromDate: scope.fromDate, toDate: scope.toDate, timeZone: scope.timeZone, coverage: scope.coverage,
    models: [...modelTotals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([model]) => model), points: [...points.values()] };
}
