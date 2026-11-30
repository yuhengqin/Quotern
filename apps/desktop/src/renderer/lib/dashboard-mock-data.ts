import type {
  DashboardDailyUsageRow,
  DashboardData,
  DashboardMetricChanges,
  DashboardProjectUsageRow,
  DashboardToolUsageInput,
  DashboardToolUsageRow,
} from '../../../../../packages/dashboard/src/lib/dashboard-model.ts';
import { normalizeProjectName } from 'quotern-core/project-label';
import type { LocalUsageMetrics } from 'quotern-core/local-metrics';
import { mergeCompleteLocalMetrics } from '../../../../../packages/dashboard/src/lib/local-metric-details.ts';

/** Empty state used while server data is loading or unavailable. */
export const emptyDashboardData: DashboardData = {
  hourlyUsage: [],
  rangeDailyUsage: [],
  heatmapDailyUsage: [],
  heatmapDays: [],
  modelRows: [],
  hourlyApiRows: [],
  todayHourlyUsage: [],
  dailyUsage: [],
  summary: {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    totalTokens: 0,
    totalCostUsd: 0,
    totalDurationMinutes: 0,
  },
  changes: { inputTokens: 0, outputTokens: 0, totalTokens: 0, totalCostUsd: 0 },
  distributions: { terminals: [], tools: [], models: [], projects: [] },
  toolModelUsage: [],
  projectModelUsage: [],
};

export function buildToolModelUsage(rows: DashboardToolUsageInput[], totalTokens = 0): DashboardToolUsageRow[] {
  type Totals = { tokens: number; costUsd: number; metricParts: (LocalUsageMetrics | undefined)[] };
  const tools = new Map<string, Totals & { models: Map<string, Totals> }>();
  for (const row of rows) {
    if (!row.source || row.tokens <= 0) continue;
    const tool = tools.get(row.source) ?? { tokens: 0, costUsd: 0, metricParts: [] as (LocalUsageMetrics | undefined)[], models: new Map() };
    tool.tokens += row.tokens;
    tool.costUsd += row.costUsd;
    tool.metricParts.push(row.localMetrics);
    for (const model of row.models) {
      const current = tool.models.get(model.model) ?? { tokens: 0, costUsd: 0, metricParts: [] };
      current.tokens += model.tokens;
      current.costUsd += model.costUsd;
      current.metricParts.push(model.localMetrics);
      tool.models.set(model.model, current);
    }
    tools.set(row.source, tool);
  }
  return [...tools.entries()].map(([source, tool]) => ({
    localMetrics: mergeCompleteLocalMetrics(tool.metricParts),
    source, tokens: tool.tokens, costUsd: tool.costUsd, pct: totalTokens > 0 ? (tool.tokens / totalTokens) * 100 : 0,
    models: [...tool.models.entries()].map(([model, usage]) => ({ model, localMetrics: mergeCompleteLocalMetrics(usage.metricParts), tokens: usage.tokens, costUsd: usage.costUsd, pct: tool.tokens > 0 ? (usage.tokens / tool.tokens) * 100 : 0 })),
  })).sort((a, b) => b.tokens - a.tokens);
}

export function buildProjectModelUsage(
  rows: Array<{
    project: string;
    tokens: number;
    costUsd: number;
    pct?: number;
    models?: Array<{
      model: string;
      source: string;
      tokens: number;
      costUsd: number;
      pct?: number;
    }>;
  }>,
  totalTokens = 0,
): DashboardProjectUsageRow[] {
  const byProject = new Map<
    string,
    {
      project: string;
      tokens: number;
      costUsd: number;
      models: Map<
        string,
        { model: string; source: string; tokens: number; costUsd: number }
      >;
    }
  >();

  for (const row of rows) {
    if (row.tokens <= 0) continue;
    const project = normalizeProjectName(row.project);
    const current = byProject.get(project) ?? {
      project,
      tokens: 0,
      costUsd: 0,
      models: new Map(),
    };
    current.tokens += row.tokens;
    current.costUsd += row.costUsd;
    for (const model of row.models ?? []) {
      if (model.tokens <= 0) continue;
      const pairKey = `${model.source}\0${model.model}`;
      const existing = current.models.get(pairKey) ?? {
        model: model.model,
        source: model.source,
        tokens: 0,
        costUsd: 0,
      };
      existing.tokens += model.tokens;
      existing.costUsd += model.costUsd;
      current.models.set(pairKey, existing);
    }
    byProject.set(project, current);
  }

  const merged = Array.from(byProject.values());
  const tokenTotal =
    totalTokens > 0
      ? totalTokens
      : merged.reduce((sum, row) => sum + row.tokens, 0);

  return merged
    .map((row) => ({
      project: row.project,
      label: row.project === 'unknown' ? '未知项目' : row.project,
      tokens: row.tokens,
      costUsd: row.costUsd,
      pct: tokenTotal > 0 ? (row.tokens / tokenTotal) * 100 : 0,
      models: [...row.models.values()]
        .map((model) => ({
          model: model.model,
          source: model.source,
          tokens: model.tokens,
          costUsd: model.costUsd,
          pct: row.tokens > 0 ? (model.tokens / row.tokens) * 100 : 0,
        }))
        .sort((a, b) => b.tokens - a.tokens),
    }))
    .sort((a, b) => b.tokens - a.tokens);
}

export function buildMetricChanges(rows: DashboardDailyUsageRow[]): DashboardMetricChanges {
  const current = rows.at(-1);
  const previous = rows.at(-2);
  if (!current || !previous) return { inputTokens: 0, outputTokens: 0, totalTokens: 0, totalCostUsd: 0 };
  const change = (value: number, before: number) => before > 0 ? ((value - before) / before) * 100 : 0;
  return {
    inputTokens: change(current.inputTokens, previous.inputTokens),
    outputTokens: change(current.outputTokens, previous.outputTokens),
    totalTokens: change(current.totalTokens, previous.totalTokens),
    totalCostUsd: change(current.costUsd, previous.costUsd),
  };
}
