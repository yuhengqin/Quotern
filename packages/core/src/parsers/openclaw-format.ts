import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import type { TokenTotals } from '../types.js';
import { computeTotalTokens } from './shared.js';

/** AutoClaw owns these profiles even though their names match OpenClaw's layout. */
export const AUTOCLAW_PROFILE_DIR = /^\.openclaw-autoclaw(?:-.+)?$/;

function toNonNeg(n: unknown): number {
  const v = typeof n === 'number' ? n : Number(n);
  if (!Number.isFinite(v) || v < 0) return 0;
  return Math.floor(v);
}

function getUsageField(usage: Record<string, unknown>, ...keys: string[]): number {
  for (const key of keys) {
    const v = usage[key];
    if (v != null && toNonNeg(v) > 0) return toNonNeg(v);
  }
  return 0;
}

/** OpenClaw wraps Codex-style usage where raw input includes cache reads. */
export function normalizeOpenclawUsage(
  usage: Record<string, unknown> | null | undefined,
): Omit<TokenTotals, 'conversation_count'> | null {
  if (!usage || typeof usage !== 'object') return null;

  const rawInput = getUsageField(
    usage,
    'input',
    'inputTokens',
    'input_tokens',
    'promptTokens',
    'prompt_tokens',
  );
  const cacheRead = getUsageField(
    usage,
    'cacheRead',
    'cache_read',
    'cache_read_input_tokens',
    'cachedInputTokens',
    'cached_input_tokens',
  );
  const cacheWrite = getUsageField(
    usage,
    'cacheWrite',
    'cache_write',
    'cache_creation_input_tokens',
    'cacheCreationInputTokens',
  );
  const output = getUsageField(
    usage,
    'output',
    'outputTokens',
    'output_tokens',
    'completionTokens',
    'completion_tokens',
  );

  const input = Math.max(0, rawInput - cacheRead);
  const delta = {
    input_tokens: input,
    cached_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    output_tokens: output,
    reasoning_output_tokens: 0,
  };
  const total = computeTotalTokens(delta);
  if (total === 0) return null;
  return { ...delta, total_tokens: total };
}

export function coerceTimestamp(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return null;
}

/** Discover session JSONL files under agents/<id>/sessions/. */
export function findClawSessionFiles(roots: string[]): string[] {
  const results: string[] = [];
  for (const root of roots) {
    const agentsDir = join(root, 'agents');
    if (!existsSync(agentsDir)) continue;

    let agentDirs;
    try {
      agentDirs = readdirSync(agentsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      continue;
    }

    for (const agentDir of agentDirs) {
      const sessionsDir = join(agentsDir, agentDir.name, 'sessions');
      if (!existsSync(sessionsDir)) continue;

      let files: string[];
      try {
        files = readdirSync(sessionsDir).filter((f) => f.endsWith('.jsonl'));
      } catch {
        continue;
      }
      for (const file of files) {
        results.push(join(sessionsDir, file));
      }
    }
  }
  results.sort((a, b) => a.localeCompare(b));
  return results;
}
