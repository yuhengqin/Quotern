import type { AnalysisChange } from 'quotern-core';
import { request } from '@/lib/api';

const path = '/functions/tud-analysis-notes';
interface Notes { token: string; revision: number; monthlyUsd: Record<string, number> }

export function loadNotes() {
  return request<Notes>(path, { cache: 'no-store' });
}

export async function saveNotes(change: AnalysisChange) {
  const { token, revision } = await loadNotes();
  if (change.revision !== revision) throw new Error('ANALYSIS_CONFLICT');
  return request<Notes>(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Quotern-Analysis': token },
    body: JSON.stringify(change) });
}

export function saveError(error: unknown) {
  if (error instanceof Error && error.message === 'ANALYSIS_CONFLICT') return 'analysis.conflict';
  if (error instanceof Error && error.message === 'ANALYSIS_INVALID_CHANGE') return 'analysis.invalid';
  return 'analysis.failedSave';
}
