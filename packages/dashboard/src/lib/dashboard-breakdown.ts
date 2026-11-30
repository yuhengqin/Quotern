import type { DailyUsageRow, ModelBreakdownRow, ProjectBreakdownRow, SourceUsageRow, UsageSummary } from 'quotern-core';
import type { LocalUsageMetrics } from 'quotern-core/local-metrics';
import { parseDailyModelKey } from 'quotern-core/daily-model-key';
import { normalizeProjectName } from 'quotern-core/project-label';
import { buildModelSourceFallback, chartColor } from './chart-data.ts';
import { mergeCompleteLocalMetrics } from './local-metric-details.ts';
import type { DashboardDistributionRow, DashboardDistributions, DashboardUsageSummary } from './dashboard-mock-data.ts';

const sourceLabels = new Map([['claude', 'claude-code'], ['qwen', 'qwen-code']]);

type ProjectTotals = Pick<ProjectBreakdownRow, 'project' | 'tokens' | 'costUsd'>;

/** Project a compact daily snapshot using the source evidence available for its models. */
export function projectDailyBreakdown(day: DailyUsageRow, rangeModels: ModelBreakdownRow[]) {
  const sourceFallback = buildModelSourceFallback(rangeModels);
  return {
    modelRows: buildModelRowsFromDailyModels(day, sourceFallback),
    projectRows: buildProjectRowsFromDaily(day, sourceFallback),
  };
}

function buildModelRowsFromDailyModels(
  day: DailyUsageRow,
  sourceFallback: Map<string, string>,
): ModelBreakdownRow[] {
  const entries = Object.entries(day.models ?? {}).filter(
    ([, tokens]) => tokens > 0,
  );
  if (entries.length === 0) return [];

  const tokenTotal = entries.reduce((sum, [, tokens]) => sum + tokens, 0);
  const costs = allocateDecimal(
    day.costUsd,
    entries.map(([, tokens]) => tokens),
  );

  return entries
    .map(([key, tokens], index) => {
      const parsed = parseDailyModelKey(key);
      const source =
        parsed.source ?? sourceFallback.get(parsed.model) ?? 'unknown';
      return {
        model: parsed.model,
        source,
        tokens,
        costUsd: costs[index] ?? 0,
        pct:
          tokenTotal > 0
            ? Math.round((tokens / tokenTotal) * 1000) / 10
            : 0,
      };
    })
    .sort((a, b) => b.tokens - a.tokens);
}

/** Rebuild project breakdown from a daily row's compact projects map. */
function buildProjectRowsFromDaily(
  day: DailyUsageRow,
  sourceFallback: Map<string, string>,
): ProjectBreakdownRow[] {
  const collapsed = new Map<
    string,
    { project: string; tokens: number; models: Record<string, number> }
  >();
  for (const row of day.projects ?? []) {
    if (row.tokens <= 0) continue;
    const project = normalizeProjectName(row.project);
    const current = collapsed.get(project) ?? {
      project,
      tokens: 0,
      models: {},
    };
    current.tokens += row.tokens;
    for (const [key, tokens] of Object.entries(row.models ?? {})) {
      if (tokens <= 0) continue;
      current.models[key] = (current.models[key] ?? 0) + tokens;
    }
    collapsed.set(project, current);
  }
  const projects = Array.from(collapsed.values());
  if (projects.length === 0) return [];

  const dayTokenTotal = projects.reduce((sum, row) => sum + row.tokens, 0);
  const projectCosts = allocateDecimal(
    day.costUsd,
    projects.map((row) => row.tokens),
  );

  return projects
    .map((project, projectIndex) => {
      const modelEntries = Object.entries(project.models ?? {}).filter(
        ([, tokens]) => tokens > 0,
      );
      const modelCosts = allocateDecimal(
        projectCosts[projectIndex] ?? 0,
        modelEntries.map(([, tokens]) => tokens),
      );
      const models = modelEntries
        .map(([key, tokens], index) => {
          const parsed = parseDailyModelKey(key);
          const source =
            parsed.source ?? sourceFallback.get(parsed.model) ?? 'unknown';
          return {
            model: parsed.model,
            source,
            tokens,
            costUsd: modelCosts[index] ?? 0,
            pct:
              project.tokens > 0
                ? Math.round((tokens / project.tokens) * 1000) / 10
                : 0,
          };
        })
        .sort((a, b) => b.tokens - a.tokens);

      return {
        project: project.project,
        tokens: project.tokens,
        costUsd: projectCosts[projectIndex] ?? 0,
        pct:
          dayTokenTotal > 0
            ? Math.round((project.tokens / dayTokenTotal) * 1000) / 10
            : 0,
        models,
      };
    })
    .sort((a, b) => b.tokens - a.tokens);
}

/** Build Agent / overview summary scoped to the fetched model breakdown. */
export function buildSummaryFromRange(
  dailyRows: DailyUsageRow[],
  modelRows: ModelBreakdownRow[],
  statsSince: string,
  today: string,
  todayFallback?: { tokens: number; costUsd: number },
): UsageSummary {
  const totalTokens = dailyRows.reduce((s, d) => s + d.tokens, 0);
  const totalCostUsd = dailyRows.reduce((s, d) => s + d.costUsd, 0);

  const todayRow = dailyRows.find((d) => d.date === today);
  const todayTokens = todayRow?.tokens ?? todayFallback?.tokens ?? 0;
  const todayCostUsd = todayRow?.costUsd ?? todayFallback?.costUsd ?? 0;

  const bySource = buildBySourceFromModels(modelRows, totalTokens);

  return {
    totalTokens,
    totalCostUsd: Math.round(totalCostUsd * 1e8) / 1e8,
    todayTokens,
    todayCostUsd: Math.round(todayCostUsd * 1e8) / 1e8,
    statsSince,
    bySource,
  };
}

function buildBySourceFromModels(
  modelRows: ModelBreakdownRow[],
  totalTokens: number,
): SourceUsageRow[] {
  type Acc = {
    tokens: number;
    costUsd: number;
    metricParts: (LocalUsageMetrics | undefined)[];
    models: Map<string, {
      tokens: number;
      costUsd: number;
      metricParts: (LocalUsageMetrics | undefined)[];
    }>;
  };
  const map = new Map<string, Acc>();

  for (const row of modelRows) {
    if (row.tokens <= 0) continue;
    let src = map.get(row.source);
    if (!src) {
      src = { tokens: 0, costUsd: 0, metricParts: [], models: new Map() };
      map.set(row.source, src);
    }
    src.tokens += row.tokens;
    src.costUsd += row.costUsd;
    src.metricParts.push(row.localMetrics);
    const m = src.models.get(row.model) ?? { tokens: 0, costUsd: 0, metricParts: [] };
    m.tokens += row.tokens;
    m.costUsd += row.costUsd;
    m.metricParts.push(row.localMetrics);
    src.models.set(row.model, m);
  }

  const grand =
    totalTokens > 0
      ? totalTokens
      : [...map.values()].reduce((s, v) => s + v.tokens, 0);

  return Array.from(map.entries())
    .map(([source, v]) => ({
      source,
      localMetrics: mergeCompleteLocalMetrics(v.metricParts),
      tokens: v.tokens,
      costUsd: Math.round(v.costUsd * 1e8) / 1e8,
      pct: grand > 0 ? Math.round((v.tokens / grand) * 1000) / 10 : 0,
      models: Array.from(v.models.entries())
        .map(([model, m]) => ({
          model,
          localMetrics: mergeCompleteLocalMetrics(m.metricParts),
          tokens: m.tokens,
          costUsd: Math.round(m.costUsd * 1e8) / 1e8,
          pct: v.tokens > 0 ? Math.round((m.tokens / v.tokens) * 1000) / 10 : 0,
        }))
        .sort((a, b) => b.tokens - a.tokens),
    }))
    .sort((a, b) => b.tokens - a.tokens);
}

export function buildDistributions(
  sources: SourceUsageRow[],
  models: ModelBreakdownRow[],
  projects: ProjectTotals[],
  summary: DashboardUsageSummary,
): DashboardDistributions {
  const toolRows = sources.map((source) => ({
    label: sourceLabels.get(source.source) ?? source.source,
    tokens: source.tokens,
    costUsd: source.costUsd,
  }));
  const modelGroups = new Map<
    string,
    { label: string; tokens: number; costUsd: number }
  >();

  for (const row of models) {
    const current = modelGroups.get(row.model) ?? {
      label: row.model,
      tokens: 0,
      costUsd: 0,
    };
    current.tokens += row.tokens;
    current.costUsd += row.costUsd;
    modelGroups.set(row.model, current);
  }

  return {
    tools:
      toolRows.length > 0
        ? normalizeDistribution(toolRows, summary, 6)
        : [],
    models:
      modelGroups.size > 0
        ? normalizeDistribution([...modelGroups.values()], summary, 6)
        : [],
    terminals: [],
    projects:
      projects.length > 0
        ? normalizeDistribution(
            collapseProjectDistribution(projects),
            summary,
            6,
          )
        : [],
  };
}

function collapseProjectDistribution(
  projects: ProjectTotals[],
): Array<{ label: string; tokens: number; costUsd: number }> {
  const byName = new Map<
    string,
    { label: string; tokens: number; costUsd: number }
  >();
  for (const row of projects) {
    const name = normalizeProjectName(row.project);
    const label = name === 'unknown' ? '未知项目' : name;
    const current = byName.get(name) ?? { label, tokens: 0, costUsd: 0 };
    current.tokens += row.tokens;
    current.costUsd += row.costUsd;
    byName.set(name, current);
  }
  return Array.from(byName.values());
}

function normalizeDistribution(
  rows: Array<{ label: string; tokens: number; costUsd: number }>,
  summary: DashboardUsageSummary,
  limit = 8,
): DashboardDistributionRow[] {
  const sorted = rows
    .filter((row) => row.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);
  const visible = sorted.slice(0, limit);
  const overflow = sorted.slice(limit);
  if (overflow.length > 0) {
    visible.push({
      label: '其他',
      tokens: overflow.reduce((total, row) => total + row.tokens, 0),
      costUsd: overflow.reduce((total, row) => total + row.costUsd, 0),
    });
  }

  const tokenValues = allocateInteger(
    summary.totalTokens,
    visible.map((row) => row.tokens),
  );
  const costValues = allocateDecimal(
    summary.totalCostUsd,
    visible.map((row) => row.costUsd || row.tokens),
  );
  const durationValues = allocateInteger(
    summary.totalDurationMinutes,
    visible.map((row) => row.tokens),
  );

  return visible.map((row, index) => ({
    id: slugify(row.label) || `item-${index}`,
    label: row.label,
    color: chartColor(index),
    tokens: tokenValues[index] ?? 0,
    costUsd: costValues[index] ?? 0,
    durationMinutes: durationValues[index] ?? 0,
  }));
}

function allocateInteger(total: number, weights: number[]): number[] {
  if (weights.length === 0) return [];
  const safeTotal = Math.max(0, Math.round(total));
  const weightTotal = weights.reduce(
    (sum, value) => sum + Math.max(0, value),
    0,
  );
  if (weightTotal <= 0) return weights.map(() => 0);

  const exact = weights.map(
    (weight) => (Math.max(0, weight) / weightTotal) * safeTotal,
  );
  const values = exact.map(Math.floor);
  const remainder = safeTotal - values.reduce((sum, value) => sum + value, 0);
  const order = exact
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction);

  for (let index = 0; index < remainder; index += 1) {
    const target = order[index % order.length];
    values[target.index] += 1;
  }

  return values;
}

function allocateDecimal(total: number, weights: number[]): number[] {
  return allocateInteger(Math.round(total * 100), weights).map(
    (value) => value / 100,
  );
}

function slugify(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}
