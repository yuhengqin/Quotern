import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withDataTransaction } from './data-transaction.js';
import { writeFileAtomicReplacing } from './atomic-file.js';

export const ANALYSIS_FILE = 'analysis-notes.json';
export const MAX_NOTES_BYTES = 8 * 1024 * 1024;
export interface TaskReview {
  id: string;
  name: string;
  members: string[];
  commits: string[];
  tests: 'unknown' | 'passed' | 'failed';
  acceptance: 'unknown' | 'accepted' | 'rework';
  rework: number | null;
}
export interface AnalysisNotes {
  version: 1;
  revision: number;
  tasks: TaskReview[];
  monthlyUsd: Record<string, number>;
}
export type AnalysisChange =
  | { revision: number; action: 'task'; review: TaskReview }
  | { revision: number; action: 'ungroup'; id: string }
  | { revision: number; action: 'price'; account: string; usd: number | null };

const validId = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
const validAccount = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9_-]{1,64}:[0-9a-f]{64}$/.test(value);
const validPrice = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 1_000_000 && Math.round(value * 100) / 100 === value;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function exact(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function validReview(row: unknown): row is TaskReview {
  return object(row) && exact(row, ['id', 'name', 'members', 'commits', 'tests', 'acceptance', 'rework'])
    && validId(row.id) && typeof row.name === 'string' && row.name.trim().length > 0 && row.name.length <= 120 && !/[\u0000-\u001f\u007f]/.test(row.name)
    && Array.isArray(row.members) && row.members.length > 0 && row.members.length <= 256
    && row.members.every(id => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id)) && new Set(row.members).size === row.members.length
    && Array.isArray(row.commits) && row.commits.length <= 32 && row.commits.every(hash => typeof hash === 'string' && /^[0-9a-f]{7,64}$/.test(hash))
    && typeof row.tests === 'string' && ['unknown', 'passed', 'failed'].includes(row.tests)
    && typeof row.acceptance === 'string' && ['unknown', 'accepted', 'rework'].includes(row.acceptance)
    && (row.rework === null || typeof row.rework === 'number' && Number.isInteger(row.rework) && row.rework >= 0 && row.rework <= 9999);
}

export function validAnalysisNotes(value: unknown): value is AnalysisNotes {
  if (!object(value) || !exact(value, ['version', 'revision', 'tasks', 'monthlyUsd']) || value.version !== 1
    || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 0
    || !object(value.monthlyUsd) || Object.keys(value.monthlyUsd).length > 512
    || !Object.entries(value.monthlyUsd).every(([key, usd]) => validAccount(key) && validPrice(usd))
    || !Array.isArray(value.tasks) || value.tasks.length > 10000) return false;
  const ids = new Set<string>(), members = new Set<string>();
  for (const row of value.tasks) {
    if (!validReview(row) || ids.has(row.id)) return false;
    ids.add(row.id);
    for (const key of row.members) {
      if (members.has(key)) return false;
      members.add(key);
    }
  }
  return true;
}

export async function readAnalysisNotes(dir: string): Promise<AnalysisNotes> {
  const raw = await readFile(join(dir, ANALYSIS_FILE), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (raw === null) return { version: 1, revision: 0, tasks: [], monthlyUsd: {} };
  if (Buffer.byteLength(raw) > MAX_NOTES_BYTES) throw new Error('ANALYSIS_NOTES_INVALID');
  const doc: unknown = JSON.parse(raw);
  if (!validAnalysisNotes(doc)) throw new Error('ANALYSIS_NOTES_INVALID');
  return doc;
}

export async function changeAnalysisNotes(dir: string, input: unknown) {
  return withDataTransaction(dir, async () => {
    const doc = await readAnalysisNotes(dir);
    if (!object(input) || !Number.isSafeInteger(input.revision)) throw new Error('ANALYSIS_INVALID_CHANGE');
    if (doc.revision !== input.revision) throw new Error('ANALYSIS_CONFLICT');
    if (input.action === 'price' && exact(input, ['revision', 'action', 'account', 'usd']) && validAccount(input.account)
      && (input.usd === null || validPrice(input.usd))) {
      if (input.usd === null) delete doc.monthlyUsd[input.account];
      else doc.monthlyUsd[input.account] = input.usd;
    } else if (input.action === 'task' && exact(input, ['revision', 'action', 'review']) && object(input.review)) {
      const review = { ...input.review, id: input.review.id === '' ? randomUUID() : input.review.id };
      if (!validReview(review)) throw new Error('ANALYSIS_INVALID_CHANGE');
      const index = doc.tasks.findIndex(row => row.id === review.id);
      if (input.review.id === '') doc.tasks.push(review);
      else if (index >= 0) doc.tasks[index] = review;
      else throw new Error('ANALYSIS_CONFLICT');
    } else if (input.action === 'ungroup' && exact(input, ['revision', 'action', 'id']) && validId(input.id)) {
      const index = doc.tasks.findIndex(row => row.id === input.id);
      if (index < 0) throw new Error('ANALYSIS_CONFLICT');
      doc.tasks.splice(index, 1);
    } else throw new Error('ANALYSIS_INVALID_CHANGE');
    doc.revision++;
    if (!validAnalysisNotes(doc)) throw new Error('ANALYSIS_CONFLICT');
    const json = JSON.stringify(doc);
    if (Buffer.byteLength(json) > MAX_NOTES_BYTES) throw new Error('ANALYSIS_NOTES_FULL');
    await writeFileAtomicReplacing(join(dir, ANALYSIS_FILE), json);
    return doc;
  }, 3000);
}
