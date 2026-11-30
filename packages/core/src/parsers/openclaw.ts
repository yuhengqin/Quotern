import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { createJsonlLineReader } from './jsonl-tail.js';
import { stat } from 'node:fs/promises';

import type { CursorsFile, QueueBucket } from '../types.js';
import { toUtcHalfHourStart } from '../queue/keys.js';
import {
  accumulateBucket,
  bucketsFromState,
  type BucketAccumulator,
} from './shared.js';
import { AUTOCLAW_PROFILE_DIR, coerceTimestamp, findClawSessionFiles, normalizeOpenclawUsage } from './openclaw-format.js';

export const OPENCLAW_COLLECTOR = 'openclaw';

interface OpenclawFileCursor {
  inode: number;
  offset: number;
}

/** All OpenClaw state roots (OPENCLAW_STATE_DIR overrides to a single root). */
export function openclawRoots(): string[] {
  const env = process.env.OPENCLAW_STATE_DIR?.trim();
  if (env) {
    const root = env.startsWith('~') ? join(homedir(), env.slice(1)) : env;
    return [root];
  }

  const home = homedir();
  const roots: string[] = [
    join(home, '.clawdbot'),
    join(home, '.moltbot'),
    join(home, '.moldbot'),
  ];
  const seen = new Set(roots);

  try {
    for (const entry of readdirSync(home, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      // AutoClaw profile dirs are owned by the autoclaw parser.
      if (AUTOCLAW_PROFILE_DIR.test(entry.name)) continue;
      if (entry.name === '.openclaw' || /^\.openclaw-.+/.test(entry.name)) {
        const full = join(home, entry.name);
        if (!seen.has(full)) {
          seen.add(full);
          roots.push(full);
        }
      }
    }
  } catch {
    // ignore unreadable home
  }

  return roots;
}

/** Discover session JSONL files under agents/<id>/sessions/. */
export function findOpenclawSessionFiles(roots = openclawRoots()): string[] {
  return findClawSessionFiles(roots);
}

function projectFromPath(filePath: string): string {
  // …/agents/<agentId>/sessions/<session>.jsonl
  const parts = filePath.split(/[/\\]/);
  const agentsIdx = parts.lastIndexOf('agents');
  if (agentsIdx >= 0 && parts[agentsIdx + 1]) return parts[agentsIdx + 1]!;
  return basename(filePath, '.jsonl') || 'unknown';
}

export interface ParseOpenclawResult {
  buckets: QueueBucket[];
  eventsParsed: number;
  filesProcessed: number;
  skipped?: boolean;
  error?: string;
}

export async function parseOpenclawIncremental(
  cursors: CursorsFile,
  statsSince: string,
): Promise<{ result: ParseOpenclawResult; cursors: CursorsFile }> {
  const sinceMs = new Date(statsSince).getTime();
  const openclaw = (cursors as CursorsFile & { openclaw?: { files: Record<string, OpenclawFileCursor> } })
    .openclaw;
  if (!openclaw) {
    (cursors as CursorsFile & { openclaw: { files: Record<string, OpenclawFileCursor> } }).openclaw = {
      files: {},
    };
  }
  const fileCursors = (
    cursors as CursorsFile & { openclaw: { files: Record<string, OpenclawFileCursor> } }
  ).openclaw.files;
  const bucketState: BucketAccumulator = new Map();

  let eventsParsed = 0;
  let filesProcessed = 0;

  for (const filePath of findOpenclawSessionFiles()) {
    const st = await stat(filePath).catch(() => null);
    if (!st?.isFile()) continue;

    const prev = fileCursors[filePath];
    const inode = st.ino;
    const sameInode = prev && prev.inode === inode;
    const truncated = sameInode && (prev.offset ?? 0) > st.size;
    const startOffset = sameInode && !truncated ? (prev.offset ?? 0) : 0;
    if (sameInode && !truncated && startOffset >= st.size) continue;

    const project = projectFromPath(filePath);
    const reader = createJsonlLineReader(filePath, startOffset);

    for await (const line of reader) {
      if (!line.trim()) continue;
      if (!line.includes('"usage"')) continue;

      let obj: {
        type?: string;
        timestamp?: unknown;
        model?: string;
        message?: {
          role?: string;
          model?: string;
          timestamp?: unknown;
          usage?: Record<string, unknown>;
        };
      };
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }

      if (obj.type !== 'message') continue;
      const msg = obj.message;
      if (!msg || msg.role !== 'assistant') continue;

      const delta = normalizeOpenclawUsage(msg.usage);
      if (!delta) continue;

      const stamp =
        coerceTimestamp(obj.timestamp) ??
        coerceTimestamp(msg.timestamp);
      if (!stamp) continue;

      const hourStart = toUtcHalfHourStart(stamp);
      if (!hourStart) continue;
      if (new Date(hourStart).getTime() < sinceMs) continue;

      const model = msg.model || obj.model || 'unknown';
      accumulateBucket(
        bucketState,
        'openclaw',
        model,
        project,
        hourStart,
        { ...delta, conversation_count: 1 },
        OPENCLAW_COLLECTOR,
      );
      eventsParsed += 1;
    }

    fileCursors[filePath] = { inode, offset: reader.nextOffset };
    filesProcessed += 1;
  }

  return {
    result: {
      buckets: bucketsFromState(bucketState, 'openclaw'),
      eventsParsed,
      filesProcessed,
    },
    cursors,
  };
}
