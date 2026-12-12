import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BACKUP_INCOMPLETE_FILE } from './backup.js';
import { selectUsageBuckets, type UsageScope, type UsageSelectionQuery, type UsageReportContext } from './usage-selection.js';
import type { QueueBucket } from './types.js';
import { validTokenQuality, type TokenQuality } from './token-quality.js';
import { aggregateLocalMetrics, type LocalUsageMetrics } from './local-metrics.js';
import { normalizeProjectName } from './project-label.js';
import { configPath } from './paths.js';
import { loadUsageSnapshot } from './queue/index.js';
import {
  computeRowCost, explainRowCost, withPersistedPricing, roundCostUsd, type RowCostExplanation,
} from './pricing/index.js';
import { addLocalDays, localDateAndHour } from './timezone.js';
import { explainUsage, type UsageInsights } from './usage-insights.js';

export const USAGE_REPORT_PERIODS = ['summary', 'overview', 'daily', 'weekly', 'monthly', 'models', 'projects'] as const;
export type UsageReportPeriod = typeof USAGE_REPORT_PERIODS[number];
export interface UsageReportQuery extends UsageSelectionQuery {
  period?: UsageReportPeriod;
}

export interface CostExplanation {
  version: 1;
  knownCostUsd: number;
  reportedCostUsd: number;
  estimatedCostUsd: number;
  totalTokens: number;
  unpricedTokens: number;
  defaultPricedTokens: number;
  /** Token amounts by recorded provenance; mixed buckets cannot be split retrospectively. */
  tokenQualityTokens: Record<TokenQuality | 'unknown', number>;
  entries: RowCostExplanation[];
}

export interface UsageReportTotals {
  tokens: number;
  /** Null whenever some consumed token fields lack prices. knownCostUsd is the priced subtotal. */
  costUsd: number | null;
  knownCostUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  localMetrics: LocalUsageMetrics;
  costExplanation: CostExplanation;
}
export interface UsageReportRow extends UsageReportTotals {
  key: string;
  label: string;
  source?: string;
  model?: string;
  project?: string;
  fromDate?: string;
  toDate?: string;
}
export interface UsageReportBreakdowns {
  daily: UsageReportRow[];
  models: UsageReportRow[];
  projects: UsageReportRow[];
}
export interface UsageReport extends UsageScope {
  insights?: UsageInsights;
  schemaVersion: 1;
  period: UsageReportPeriod;
  summary: UsageReportTotals;
  rows: UsageReportRow[];
  /** Overview dimensions share the selected buckets, pricing and coverage above. Never add their totals together. */
  breakdowns?: UsageReportBreakdowns;
}

function reportQuality(row: QueueBucket): TokenQuality | 'unknown' {
  // Historical reads also admit malformed evidence. Reject it before using it as a property key.
  if (row.token_quality !== undefined && !validTokenQuality(row.token_quality)) return 'unknown';
  return row.collector === 'codex-ledger' ? 'ledger' : row.token_quality ?? 'unknown';
}

export function aggregateCostExplanation(rows: readonly QueueBucket[]): CostExplanation {
  const result: CostExplanation = {
    version: 1, knownCostUsd: 0, reportedCostUsd: 0, estimatedCostUsd: 0,
    totalTokens: 0, unpricedTokens: 0, defaultPricedTokens: 0,
    tokenQualityTokens: { recorded: 0, estimated: 0, ledger: 0, mixed: 0, unknown: 0 }, entries: [],
  };
  const entries = new Map<string, RowCostExplanation>();
  for (const row of rows) {
    const detail = explainRowCost(row);
    const cost = computeRowCost(row);
    result.knownCostUsd += cost;
    result.totalTokens += detail.tokens;
    result.unpricedTokens += detail.unpricedTokens;
    if (detail.costKind === 'reported') result.reportedCostUsd += cost;
    else result.estimatedCostUsd += cost;
    if (detail.matchMethod === 'default') result.defaultPricedTokens += detail.tokens;
    result.tokenQualityTokens[reportQuality(row)] += detail.tokens;
    const key = JSON.stringify([detail.source, detail.model, detail.matchMethod, detail.priceTable, detail.matchedModel, detail.costKind]);
    const previous = entries.get(key);
    if (previous) {
      previous.tokens += detail.tokens;
      previous.unpricedTokens += detail.unpricedTokens;
      previous.costUsd = previous.costUsd === null && detail.costUsd === null ? null : (previous.costUsd ?? 0) + (detail.costUsd ?? 0);
      if (detail.requestPricing) {
        const old = previous.requestPricing;
        previous.requestPricing = { requests: (old?.requests ?? 0) + detail.requestPricing.requests, legacyTokens: (old?.legacyTokens ?? 0) + detail.requestPricing.legacyTokens,
          ruleReferences: [...new Set([...(old?.ruleReferences ?? []), ...detail.requestPricing.ruleReferences])], serviceTiers: [...new Set([...(old?.serviceTiers ?? []), ...detail.requestPricing.serviceTiers])] };
      }
    } else {
      entries.set(key, { ...detail });
    }
  }
  result.knownCostUsd = roundCostUsd(result.knownCostUsd);
  result.reportedCostUsd = roundCostUsd(result.reportedCostUsd);
  result.estimatedCostUsd = roundCostUsd(result.estimatedCostUsd);
  result.entries = [...entries.values()].map((entry) => ({ ...entry, costUsd: entry.costUsd === null ? null : roundCostUsd(entry.costUsd) }))
    .sort((a, b) => b.tokens - a.tokens || a.source.localeCompare(b.source) || a.model.localeCompare(b.model));
  return result;
}

export function usageReportTotals(rows: readonly QueueBucket[]): UsageReportTotals {
  const costExplanation = aggregateCostExplanation(rows);
  const sum = (key: keyof Pick<QueueBucket, 'input_tokens' | 'output_tokens' | 'cached_input_tokens' | 'cache_creation_input_tokens' | 'reasoning_output_tokens'>) => rows.reduce((n, row) => n + (row[key] ?? 0), 0);
  return {
    tokens: costExplanation.totalTokens,
    costUsd: costExplanation.unpricedTokens > 0 ? null : costExplanation.knownCostUsd,
    knownCostUsd: costExplanation.knownCostUsd,
    inputTokens: sum('input_tokens'), outputTokens: sum('output_tokens'),
    cacheReadTokens: sum('cached_input_tokens'), cacheWriteTokens: sum('cache_creation_input_tokens'), reasoningTokens: sum('reasoning_output_tokens'),
    localMetrics: aggregateLocalMetrics(rows), costExplanation,
  };
}

/** Pure query over the same local buckets as the UI. Does not widen collection or read raw conversations. */
function buildReport(rows: readonly QueueBucket[], query: UsageReportQuery, context: UsageReportContext, includeInsights: boolean): UsageReport {
  const period = query.period ?? 'summary';
  if (!(USAGE_REPORT_PERIODS as readonly string[]).includes(period)) throw new Error('无效的报表类型');
  const { selected, scope, now } = selectUsageBuckets(rows, query, context);
  const { fromDate, toDate, coverage, filters } = scope;
  const summary = usageReportTotals(selected);
  const groupRows = (dimension: Exclude<UsageReportPeriod, 'overview'>): UsageReportRow[] => {
    const groups = new Map<string, { identity: Omit<UsageReportRow, keyof UsageReportTotals>; rows: QueueBucket[] }>();
    for (const row of selected) {
      const date = localDateAndHour(row.hour_start).date;
      let key = 'summary';
      let identity: Omit<UsageReportRow, keyof UsageReportTotals> = { key, label: '合计' };
      if (dimension === 'models') {
        key = JSON.stringify([row.source, row.model]);
        identity = { key, label: row.model, source: row.source, model: row.model };
      } else if (dimension === 'projects') {
        key = normalizeProjectName(row.project || 'unknown');
        identity = { key, label: key, project: key };
      } else if (dimension !== 'summary') {
        key = dimension === 'daily' ? date : dimension === 'monthly' ? date.slice(0, 7)
          : addLocalDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
        const start = dimension === 'monthly' ? `${key}-01` : key;
        const end = dimension === 'weekly' ? addLocalDays(start, 6) : dimension === 'monthly'
          ? new Date(Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)), 0)).toISOString().slice(0, 10) : date;
        identity = { key, label: key, fromDate: start < coverage.fromDate ? coverage.fromDate : start, toDate: end > toDate ? toDate : end };
      }
      const group = groups.get(key) ?? { identity, rows: [] };
      group.rows.push(row);
      groups.set(key, group);
    }
    const reportRows = [...groups.values()].map((group) => ({ ...group.identity, ...usageReportTotals(group.rows) }));
    reportRows.sort(dimension === 'models' || dimension === 'projects' ? (a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key) : (a, b) => a.key.localeCompare(b.key));
    if (dimension === 'summary' && !reportRows.length) reportRows.push({ key: 'summary', label: '合计', ...summary });
    return reportRows;
  };
  const reportRows = period === 'overview' ? [{ key: 'summary', label: '合计', ...summary }] : groupRows(period);
  const breakdowns = period === 'overview'
    ? { daily: groupRows('daily'), models: groupRows('models'), projects: groupRows('projects') } : undefined;
  const report: UsageReport = {
    ...scope, schemaVersion: 1, period, summary, rows: reportRows, ...(breakdowns ? { breakdowns } : {}),
  };
  if (includeInsights && period === 'overview') {
    const start = Date.parse(query.fromTime ?? `${fromDate}T00:00:00+08:00`);
    const end = Math.min(now.getTime(), Date.parse(query.toTime ?? `${addLocalDays(toDate, 1)}T00:00:00+08:00`));
    const previousStart = start - (end - start);
    const comparable = end > start && previousStart >= Date.parse(context.collectSince) && !coverage.limited && !coverage.invalidRows;
    const previous = comparable ? buildReport(rows, { period: 'overview', fromTime: new Date(previousStart).toISOString(), toTime: new Date(start).toISOString(),
      sources: filters.sources, ...(filters.model ? { model: filters.model } : {}), ...(filters.project ? { project: filters.project } : {}) }, context, false) : null;
    report.insights = explainUsage(report, previous);
  }
  return report;
}

export function buildUsageReport(rows: readonly QueueBucket[], query: UsageReportQuery, context: UsageReportContext): UsageReport {
  return buildReport(rows, query, context, true);
}

export async function readUsageConfig(dataDir: string) {
  try { await access(join(dataDir, BACKUP_INCOMPLETE_FILE)); throw new Error('BACKUP_INCOMPLETE'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  let raw: unknown;
  try { raw = JSON.parse(await readFile(configPath(dataDir), 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('未找到本地用量配置，请先使用 Quotern 采集数据或指定 --data-dir');
    throw new Error('无法读取本地用量配置；只读查询不会修复配置', { cause: error });
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('本地用量配置无效');
  const config = raw as Record<string, unknown>;
  const collectSince = typeof config.localCollectSince === 'string' && config.localCollectSince.trim()
    ? config.localCollectSince : config.statsSince;
  if (typeof collectSince !== 'string' || !Number.isFinite(Date.parse(collectSince))) throw new Error('本地配置的采集起点无效');
  const lastSyncAt = typeof config.lastSyncAt === 'string' && Number.isFinite(Date.parse(config.lastSyncAt)) ? config.lastSyncAt : null;
  return { collectSince, lastSyncAt };
}

/** Read only persisted metadata and queue snapshots. No config repair, locks, runtime ownership or network. */
export async function readUsageReport(dataDir: string, query: UsageReportQuery, options?: { now?: Date }): Promise<UsageReport> {
  const { collectSince, lastSyncAt } = await readUsageConfig(dataDir);
  const { rows, since } = await loadUsageSnapshot(dataDir, collectSince);
  return withPersistedPricing(dataDir, () => buildUsageReport(rows, query, {
    collectSince: since, snapshot: 'persisted', now: options?.now,
    lastSyncAt,
  }));
}
