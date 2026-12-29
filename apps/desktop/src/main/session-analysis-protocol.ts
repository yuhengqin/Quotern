import type { PricingSnapshot, QueueBucket, SessionUsageRow, TudConfig } from 'quotern-core';
import type { QuotaState } from '../shared/quota';

const ROUTES = new Set(['/functions/tud-session-activity', '/functions/tud-session-list', '/functions/tud-session-detail', '/functions/tud-tasks', '/functions/tud-subscription-usage', '/functions/tud-performance', '/functions/tud-usage-sessions']);
export interface AnalysisRequestInit { method?: string; headers?: Record<string, string>; body?: string }
export interface AnalysisContext {
  dataDir: string;
  config: TudConfig;
  bucketRevision: number;
  collectSince: string;
  rows: QueueBucket[];
  pricingFingerprint: string;
  pricing: PricingSnapshot;
  quotaState: QuotaState | null;
}
export type AnalysisSnapshot = Omit<AnalysisContext, 'rows' | 'pricing'> & { rows?: SessionUsageRow[]; pricing?: PricingSnapshot };
export interface AnalysisResult { status: number; body: unknown }
export type AnalysisRequest = { type: 'request'; id: number; url: string; init?: AnalysisRequestInit; snapshot: AnalysisSnapshot };
export type AnalysisResponse = { type: 'ready'; pid: number } | { type: 'result'; id: number; result: AnalysisResult } | { type: 'error'; id: number; error: string };

/** Exact read-only routes: never give the analysis process an admin/write path. */
export function isSessionAnalysisRequest(url: string, method = 'GET'): boolean {
  try { return method.toUpperCase() === 'GET' && ROUTES.has(new URL(url, 'http://tud.local').pathname); }
  catch { return false; }
}

/** Keep exact time boundaries and the stored activity signal separately from the five token components. */
export async function sessionUsageRows(rows: readonly QueueBucket[], stillActive?: () => boolean): Promise<SessionUsageRow[]> {
  const result: SessionUsageRow[] = [];
  const sources = new Map<string, Map<string, SessionUsageRow>>();
  for (let index = 0; index < rows.length; index++) {
    if (index > 0 && index % 8192 === 0) {
      await new Promise<void>(resolve => setImmediate(resolve));
      if (stillActive && !stillActive()) throw new Error('session analysis worker stopped');
    }
    const row = rows[index]!;
    let slots = sources.get(row.source);
    if (!slots) {
      slots = new Map();
      sources.set(row.source, slots);
    }
    // Antigravity transcript buckets identify the conversation and model even when the message index doesn't.
    const bySession = row.source === 'antigravity';
    const key = bySession ? JSON.stringify([row.hour_start, row.project, row.model]) : row.hour_start;
    let slot = slots.get(key);
    if (!slot) {
      slot = { source: row.source, hour_start: row.hour_start, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0,
        cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0, conversation_count: 0 };
      if (bySession) { slot.project = row.project; slot.model = row.model; }
      slots.set(key, slot);
      result.push(slot);
    }
    // Match computeTokens for older records before summing across projects.
    slot.input_tokens += row.input_tokens ?? 0;
    slot.output_tokens += row.output_tokens ?? 0;
    slot.cached_input_tokens += row.cached_input_tokens ?? 0;
    slot.cache_creation_input_tokens += row.cache_creation_input_tokens ?? 0;
    slot.reasoning_output_tokens += row.reasoning_output_tokens ?? 0;
    slot.total_tokens += row.total_tokens ?? 0;
    slot.conversation_count += row.conversation_count ?? 0;
  }
  return result;
}
