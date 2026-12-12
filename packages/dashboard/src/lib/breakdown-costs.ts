import type { CostExplanation } from 'quotern-core';
import type { DashboardProjectUsageRow, DashboardToolUsageRow } from './dashboard-model.ts';

type CostPart = Pick<CostExplanation['entries'][number], 'model' | 'source' | 'tokens' | 'costUsd' | 'unpricedTokens'>;
type Subtotal = { tokens: number; costUsd: number; unpricedTokens: number };

function addCost(totals: Map<string, Subtotal>, key: string, entry: CostPart) {
  const total = totals.get(key) ?? { tokens: 0, costUsd: 0, unpricedTokens: 0 };
  total.tokens += entry.tokens;
  total.costUsd += entry.costUsd ?? 0;
  total.unpricedTokens += entry.unpricedTokens;
  totals.set(key, total);
}

// Never attach an amount from a different snapshot to the visible Token count.
function matchingCost(tokens: number, total?: Subtotal) {
  return total?.tokens === tokens
    ? { costUsd: total.costUsd, unpricedTokens: total.unpricedTokens }
    : { costUsd: 0, unpricedTokens: tokens };
}

export function applyToolCosts(rows: DashboardToolUsageRow[], entries: readonly CostPart[] = []) {
  const sources = new Map<string, Subtotal>();
  const models = new Map<string, Subtotal>();
  for (const entry of entries) {
    addCost(sources, entry.source, entry);
    addCost(models, `${entry.source}\0${entry.model}`, entry);
  }
  return rows.map(row => ({
    ...row, ...matchingCost(row.tokens, sources.get(row.source)),
    models: row.models.map(model => ({
      ...model, ...matchingCost(model.tokens, models.get(`${row.source}\0${model.model}`)),
    })),
  }));
}

type ProjectCosts = {
  key: string;
  costExplanation: Pick<CostExplanation, 'totalTokens' | 'knownCostUsd' | 'unpricedTokens'> & { entries: readonly CostPart[] };
};

export function applyProjectCosts(rows: DashboardProjectUsageRow[], reportRows: readonly ProjectCosts[] = []) {
  const projects = new Map(reportRows.map(row => [row.key, row.costExplanation]));
  return rows.map(row => {
    const cost = projects.get(row.project);
    const models = new Map<string, Subtotal>();
    for (const entry of cost?.entries ?? []) addCost(models, `${entry.source}\0${entry.model}`, entry);
    return {
      ...row,
      ...matchingCost(row.tokens, cost && { tokens: cost.totalTokens, costUsd: cost.knownCostUsd, unpricedTokens: cost.unpricedTokens }),
      models: row.models.map(model => ({
        ...model, ...matchingCost(model.tokens, models.get(`${model.source}\0${model.model}`)),
      })),
    };
  });
}
