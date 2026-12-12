import {
  CursorSafeStorageError,
  unwrapCursorAccessToken,
} from '../quota/readers/cursor-safe-storage.js';
import { proxyAwareFetch } from '../quota/readers/quota-fetch-state.js';
import { accountReference } from '../account-reference.js';
import { localEvidence, validUsageFields } from '../local-metrics.js';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import type { CursorsFile, QueueBucket, TokenTotals } from '../types.js';
import { cursorAppDir, cursorCliConfigPath, cursorStateVscdbPath } from '../paths.js';
import { toUtcHalfHourStart } from '../queue/keys.js';
import {
  accumulateBucket,
  bucketStateKey,
  bucketsFromState,
  computeTotalTokens,
  type BucketAccumulator,
} from './shared.js';
import { isSqliteLockError, queryDbJson, readSqliteWithSnapshot } from './sqlite.js';

const ACCESS_TOKEN_KEY = 'cursorAuth/accessToken';
const SESSION_COOKIE = 'WorkosCursorSessionToken';
const DEFAULT_FETCH_TIMEOUT_MS = 180_000;

function cursorFetchTimeoutMs(): number {
  const configuredTimeoutMs = Number(
    process.env.QUOTERN_CURSOR_FETCH_TIMEOUT_MS,
  );
  return Number.isSafeInteger(configuredTimeoutMs) && configuredTimeoutMs > 0
    ? configuredTimeoutMs
    : DEFAULT_FETCH_TIMEOUT_MS;
}

/** Prefer the last accepted candidate only while the current login still supplies it. */
const COOKIE_CACHE_TTL_MS = 30 * 60_000;

let cookieCache: { cookie: string; dbPath: string; baseUrl: string; cachedAt: number } | null = null;

/** Test seam. */
export function resetCursorCookieCache(): void {
  cookieCache = null;
}

const WORKOS_OAUTH_SUBJECT_RE = /^(google-oauth2|github|oidc|auth0)\|[^|]+$/;

export class CursorNotLoggedInError extends Error {
  skip = true;
  constructor(message = 'Cursor 未登录，请在 Cursor 中重新登录') {
    super(message);
    this.name = 'CursorNotLoggedInError';
  }
}

export class CursorSyncSkippedError extends Error {
  skip = true;
  constructor(message: string) {
    super(message);
    this.name = 'CursorSyncSkippedError';
  }
}

function normalizeCursorSubject(subject: string): string | null {
  if (!subject) return null;
  const native = subject.match(/\|(user_[A-Za-z0-9_]+)$/);
  if (native) return native[1]!;
  if (WORKOS_OAUTH_SUBJECT_RE.test(subject)) return subject;
  return null;
}

function readCliAuthId(configPath: string): string | null {
  try {
    if (!existsSync(configPath)) return null;
    const raw = readFileSync(configPath, 'utf8');
    const config = JSON.parse(raw) as { authInfo?: { authId?: unknown } };
    return typeof config.authInfo?.authId === 'string' && config.authInfo.authId.trim()
      ? config.authInfo.authId.trim()
      : null;
  } catch {
    return null;
  }
}

function decodeJwtSub(jwt: string): string | null {
  try {
    const parts = jwt.split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString()) as { sub?: unknown };
    return typeof payload.sub === 'string' && payload.sub.trim() ? payload.sub.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Cookie userIds to try. JWT subject first — `cli-config.json` can hold a
 * different/stale account, and pairing that id with the current access token
 * is a persistent 401.
 */
export function collectCursorSessionUserIds(jwt: string, cliAuthId?: string | null): string[] {
  const ids: string[] = [];
  const add = (value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed || ids.includes(trimmed)) return;
    if (!normalizeCursorSubject(trimmed) && !/^user_[A-Za-z0-9_]+$/.test(trimmed)) return;
    ids.push(trimmed);
  };
  const jwtSub = decodeJwtSub(jwt);
  add(normalizeCursorSubject(jwtSub ?? ''));
  add(jwtSub);
  add(normalizeCursorSubject(cliAuthId ?? ''));
  add(cliAuthId);
  return ids;
}

function readAccessToken(dbPath: string): string | null {
  const sql = `SELECT value FROM ItemTable WHERE key = '${ACCESS_TOKEN_KEY}' LIMIT 1`;
  const rows = readSqliteWithSnapshot(dbPath, (snapshot) =>
    queryDbJson(snapshot, sql, { maxBuffer: 4 * 1024 * 1024, timeout: 15_000 }),
  );
  const value = rows[0]?.value;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function sessionCookiesFromJwt(jwt: string, baseUrl: string) {
  const cliAuthId = baseUrl.startsWith('https:') ? readCliAuthId(cursorCliConfigPath()) : null;
  const subjects = collectCursorSessionUserIds(jwt);
  const cookies = collectCursorSessionUserIds(jwt, cliAuthId).map(
    (userId) => `${SESSION_COOKIE}=${userId}%3A%3A${jwt}`,
  );
  // JWT candidates precede CLI-only fallbacks, which can be stale.
  return { cookies, subject: subjects[0], subjectCookies: cookies.slice(0, subjects.length) };
}

async function fetchUsageCsvTrying(
  cookies: string[],
  baseUrl: string,
): Promise<{ csv: string; cookie: string }> {
  let lastAuthError: CursorNotLoggedInError | null = null;
  for (const cookie of cookies) {
    try {
      return { csv: await fetchUsageCsv(cookie, baseUrl), cookie };
    } catch (err) {
      if (err instanceof CursorNotLoggedInError) {
        lastAuthError = err;
        continue;
      }
      throw err;
    }
  }
  throw lastAuthError ?? new CursorNotLoggedInError();
}

const OFFICIAL_CURSOR_ORIGINS = new Set(['https://cursor.com', 'https://www.cursor.com']);

function expandUserHome(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2));
  return value;
}

function canonicalContainmentPath(targetPath: string): string {
  const resolved = resolve(targetPath);
  let real = resolved;
  try {
    real = realpathSync(resolved);
  } catch {
    try {
      real = join(realpathSync(dirname(resolved)), basename(resolved));
    } catch {
      real = resolved;
    }
  }
  return process.platform === 'win32' || process.platform === 'darwin'
    ? real.toLowerCase()
    : real;
}

function isWithinDirectory(targetPath: string, directoryPath: string): boolean {
  const rel = relative(canonicalContainmentPath(directoryPath), canonicalContainmentPath(targetPath));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function resolveCursorUsageBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.CURSOR_WEB_BASE_URL?.trim();
  if (!raw) return 'https://cursor.com';
  try {
    const parsed = new URL(raw);
    if (
      parsed.username
      || parsed.password
      || (parsed.pathname !== '/' && parsed.pathname !== '')
      || parsed.search
      || parsed.hash
    ) {
      return null;
    }
    if (parsed.protocol === 'https:' && OFFICIAL_CURSOR_ORIGINS.has(parsed.origin)) {
      return parsed.origin;
    }
    const explicitDbPath = env.CURSOR_STATE_DB_PATH?.trim();
    if (
      env.QUOTERN_DEV_ISOLATED === '1'
      && env.QUOTERN_CURSOR_TEST_LOOPBACK === '1'
      && explicitDbPath
      && !isWithinDirectory(expandUserHome(explicitDbPath), cursorAppDir())
      && parsed.protocol === 'http:'
      && (parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]')
    ) {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

async function fetchUsageCsv(cookie: string, baseUrl: string): Promise<string> {
  const url = `${baseUrl}/api/dashboard/export-usage-events-csv?strategy=tokens`;

  let resp: Response;
  try {
    resp = await proxyAwareFetch(url, {
      headers: {
        Accept: 'text/csv,*/*;q=0.8',
        Cookie: cookie,
        Origin: baseUrl,
        Referer: `${baseUrl}/dashboard?tab=usage`,
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(cursorFetchTimeoutMs()),
    });
  } catch (err) {
    const reason = err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'network';
    throw new CursorSyncSkippedError(`Cursor 用量拉取跳过 (${reason})`);
  }

  if (resp.status === 401 || resp.status === 403) {
    throw new CursorNotLoggedInError();
  }
  if (!resp.ok) {
    if (resp.status === 429 || resp.status >= 500) {
      throw new CursorSyncSkippedError(`Cursor 用量拉取跳过 (HTTP ${resp.status})`);
    }
    throw new Error(`Cursor API 返回 ${resp.status}`);
  }
  try {
    return await resp.text();
  } catch (err) {
    const reason = err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'network';
    throw new CursorSyncSkippedError(`Cursor 用量拉取跳过 (${reason})`);
  }
}

function incompleteExport(): never {
  throw new CursorSyncSkippedError('Cursor 用量导出格式异常或不完整，已保留上次数据。请稍后重新同步。');
}

function parseCsvLine(line: string, strict: boolean): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === ',') {
      fields.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (strict && inQuotes) incompleteExport();
  fields.push(current);
  return fields;
}

function stripQuotes(value: string): string {
  const v = value.trim();
  if (v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1);
  return v;
}

function toNum(value: string | undefined): number {
  if (value == null) return 0;
  const n = Number(String(value).replace(/,/g, '').trim());
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function toFloat(value: string | undefined): number {
  if (value == null) return 0;
  const n = Number(String(value).replace(/,/g, '').trim());
  return Number.isFinite(n) && n > 0 ? n : 0;
}

interface CursorCsvRecord {
  cacheComplete?: boolean;
  date: string;
  model: string;
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
}

export function parseCursorCsv(csvText: string): CursorCsvRecord[] {
  return readCursorCsv(csvText, false);
}

function readCursorCsv(csvText: string, strict: boolean): CursorCsvRecord[] {
  const lines = csvText.split('\n').filter((l) => l.trim().length > 0);
  if (!lines.length) return strict ? incompleteExport() : [];

  const headerFields = parseCsvLine(lines[0]!, strict).map(stripQuotes);
  const columnIndex = new Map<string, number>();
  for (let i = 0; i < headerFields.length; i++) {
    columnIndex.set(headerFields[i]!, i);
  }

  const dateIdx = columnIndex.get('Date');
  const modelIdx = columnIndex.get('Model');
  const inputWithIdx = columnIndex.get('Input (w/ Cache Write)');
  const inputWithoutIdx = columnIndex.get('Input (w/o Cache Write)');
  const cacheReadIdx = columnIndex.get('Cache Read');
  const outputIdx = columnIndex.get('Output Tokens');
  const totalIdx = columnIndex.get('Total Tokens');
  const costIdx = columnIndex.get('Cost');

  const required = [dateIdx, modelIdx, inputWithIdx, inputWithoutIdx, cacheReadIdx, outputIdx, totalIdx];
  if (required.some((idx) => idx === undefined)) return strict ? incompleteExport() : [];
  if (strict && columnIndex.size !== headerFields.length) incompleteExport();

  const minFields = Math.max(...required.filter((x): x is number => x !== undefined)) + 1;
  const records: CursorCsvRecord[] = [];

  for (let i = 1; i < lines.length; i++) {
    const fields = parseCsvLine(lines[i]!, strict);
    if (strict && (fields.length !== headerFields.length || !Number.isFinite(Date.parse(fields[dateIdx!]!)) ||
      [inputWithIdx!, inputWithoutIdx!, cacheReadIdx!, outputIdx!, totalIdx!].some(idx => {
        const raw = fields[idx]?.trim().replaceAll(',', '');
        return !raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw));
      }))) incompleteExport();
    if (fields.length < minFields) continue;

    const inputWithCache = toNum(fields[inputWithIdx!]);
    const inputWithoutCache = toNum(fields[inputWithoutIdx!]);
    if (strict && inputWithCache < inputWithoutCache) incompleteExport();
    const record: CursorCsvRecord = {
      cacheComplete:
        [inputWithIdx!, inputWithoutIdx!, cacheReadIdx!].every((idx) => {
          const value = fields[idx]?.replace(/,/g, '').trim();
          return !!value && validUsageFields([Number(value)]);
        }) && inputWithCache >= inputWithoutCache,
      date: stripQuotes(fields[dateIdx!]!),
      model: stripQuotes(fields[modelIdx!]!),
      inputTokens: inputWithoutCache,
      cacheWriteTokens: Math.max(0, inputWithCache - inputWithoutCache),
      cacheReadTokens: toNum(fields[cacheReadIdx!]),
      outputTokens: toNum(fields[outputIdx!]),
      totalTokens: toNum(fields[totalIdx!]),
      costUsd: costIdx !== undefined ? toFloat(fields[costIdx]) : 0,
    };

    if (strict && record.totalTokens > 0 && !normalizeCursorRecord(record)) incompleteExport();
    if (record.totalTokens <= 0 && record.inputTokens <= 0 && record.outputTokens <= 0) continue;
    records.push(record);
  }

  return records;
}

function normalizeCursorRecord(record: CursorCsvRecord): TokenTotals | null {
  const input = Math.max(0, record.inputTokens);
  const cacheWrite = Math.max(0, record.cacheWriteTokens);
  const cacheRead = Math.max(0, record.cacheReadTokens);
  const output = Math.max(0, record.outputTokens);
  const totals = {
    input_tokens: input,
    output_tokens: output,
    cached_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    reasoning_output_tokens: 0,
  };
  const total = computeTotalTokens(totals);
  if (total === 0) return null;
  return {
    ...totals,
    total_tokens: total,
    conversation_count: 1,
    token_quality: 'recorded',
    local_metrics: localEvidence(
      1,
      true,
      record.cacheComplete !== false,
      record.cacheComplete !== false,
    ),
  };
}

export function recordsToBuckets(
  records: CursorCsvRecord[],
  statsSince: string,
): QueueBucket[] {
  const sinceMs = new Date(statsSince).getTime();
  const bucketState: BucketAccumulator = new Map();
  const costByKey = new Map<string, number>();

  for (const record of records) {
    const delta = normalizeCursorRecord(record);
    if (!delta) continue;
    const hourStart = toUtcHalfHourStart(record.date);
    if (!hourStart || new Date(hourStart).getTime() < sinceMs) continue;

    const model = record.model || 'unknown';
    accumulateBucket(bucketState, 'cursor', model, 'unknown', hourStart, delta);

    if (record.costUsd > 0) {
      const key = bucketStateKey('cursor', model, 'unknown', hourStart);
      costByKey.set(key, (costByKey.get(key) ?? 0) + record.costUsd);
    }
  }

  return bucketsFromState(bucketState, 'cursor').map((bucket) => {
    const key = bucketStateKey(bucket.source, bucket.model, bucket.project, bucket.hour_start);
    const reported = costByKey.get(key);
    if (reported != null && reported > 0) {
      return { ...bucket, reported_cost_usd: reported };
    }
    return bucket;
  });
}

export interface ParseCursorResult {
  buckets: QueueBucket[];
  eventsParsed: number;
  filesProcessed: number;
  skipped?: boolean;
  skipReason?: 'absent' | 'throttled';
  error?: string;
}

export interface ParseCursorOptions {
  /**
   * Skip the remote CSV fetch when the last successful sync is newer than
   * this. Background poll uses it so cursor.com is not hit every minute;
   * manual / hook syncs pass nothing and always fetch.
   */
  minFetchIntervalMs?: number;
}

export async function parseCursorIncremental(
  cursors: CursorsFile,
  statsSince: string,
  options: ParseCursorOptions = {},
): Promise<{ result: ParseCursorResult; cursors: CursorsFile }> {
  if (!cursors.cursor) {
    cursors.cursor = {};
  }

  if (options.minFetchIntervalMs && cursors.cursor.lastSyncAt) {
    const elapsed = Date.now() - Date.parse(cursors.cursor.lastSyncAt);
    if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < options.minFetchIntervalMs) {
      // Fresh enough; skip without touching state.vscdb or the network.
      // Intentionally leave lastError untouched — this is not a failure.
      return {
        result: {
          buckets: [],
          eventsParsed: 0,
          filesProcessed: 0,
          skipped: true,
          skipReason: 'throttled',
          error: 'Cursor 用量拉取节流（距上次同步过近）',
        },
        cursors,
      };
    }
  }

  const baseUrl = resolveCursorUsageBaseUrl();
  if (!baseUrl) {
    cursors.cursor.lastError = '自定义 Cursor 地址不受支持';
    return {
      result: { buckets: [], eventsParsed: 0, filesProcessed: 0, skipped: true, error: cursors.cursor.lastError },
      cursors,
    };
  }

  const dbPath = cursorStateVscdbPath();
  if (!existsSync(dbPath)) {
    cursors.cursor.lastError = 'Cursor 未安装或未登录';
    return {
      result: { buckets: [], eventsParsed: 0, filesProcessed: 0, skipped: true, skipReason: 'absent', error: cursors.cursor.lastError },
      cursors,
    };
  }

  const cacheAtStart = cookieCache;
  const currentToken = (): string => {
    try {
      const token = existsSync(dbPath) && readAccessToken(dbPath);
      if (!token) throw new CursorSyncSkippedError('Cursor 未登录');
      return token;
    } catch (err) {
      if (err instanceof Error && err.message.includes('ENOENT')) {
        throw new CursorSyncSkippedError('需要 sqlite3 CLI 或 Node >= 22.5 以读取 Cursor 数据库');
      }
      if (isSqliteLockError(err)) {
        throw new CursorSyncSkippedError('Cursor 数据库被锁定，本轮跳过');
      }
      throw err;
    }
  };

  const loadSession = async () => {
    const rawToken = currentToken();
    let jwt: string;
    try {
      // Background sync never triggers a system Keychain/keyring prompt.
      jwt = await unwrapCursorAccessToken(rawToken, { allowKeychainPrompt: false });
    } catch (err) {
      if (err instanceof CursorSafeStorageError) {
        throw new CursorSyncSkippedError(err.message);
      }
      throw new CursorSyncSkippedError('无法解密 Cursor 登录信息');
    }
    const session = sessionCookiesFromJwt(jwt, baseUrl);
    if (!session.cookies.length) throw new CursorSyncSkippedError('无法解析 Cursor 会话凭证');
    return { rawToken, ...session };
  };

  try {
    let session = await loadSession();
    const preferred = cacheAtStart?.dbPath === dbPath && cacheAtStart.baseUrl === baseUrl
      && Date.now() - cacheAtStart.cachedAt < COOKIE_CACHE_TTL_MS && session.cookies.includes(cacheAtStart.cookie)
      ? cacheAtStart.cookie : null;
    let fetched;
    try {
      fetched = await fetchUsageCsvTrying(preferred ? [preferred] : session.cookies, baseUrl);
    } catch (error) {
      if (!preferred || !(error instanceof CursorNotLoggedInError)) throw error;
      session = await loadSession();
      fetched = await fetchUsageCsvTrying(session.cookies, baseUrl);
    }
    if (cursorStateVscdbPath() !== dbPath || currentToken() !== session.rawToken) {
      throw new CursorSyncSkippedError('Cursor 登录状态已变化，本轮用量将在下次同步时重新读取');
    }

    cookieCache = { cookie: fetched.cookie, dbPath, baseUrl, cachedAt: Date.now() };
    const records = readCursorCsv(fetched.csv, true);
    const accountRef = session.subject && session.subjectCookies.includes(fetched.cookie)
      ? accountReference('cursor', session.subject) : undefined;
    const buckets = recordsToBuckets(records, statsSince);
    for (const row of buckets) row.snapshot = { basis: 'cursor-export', ...(accountRef ? { accountRef } : {}) };

    let latestTs: string | null = null;
    for (const record of records) {
      if (!latestTs || Date.parse(record.date) > Date.parse(latestTs)) latestTs = record.date;
    }

    cursors.cursor.lastRecordTimestamp = latestTs;
    cursors.cursor.lastSyncAt = new Date().toISOString();
    cursors.cursor.lastError = null;

    return {
      result: {
        buckets,
        eventsParsed: records.length,
        filesProcessed: 1,
      },
      cursors,
    };
  } catch (err) {
    if (err instanceof CursorNotLoggedInError && cookieCache === cacheAtStart) {
      cookieCache = null;
    }
    if (err instanceof CursorNotLoggedInError || err instanceof CursorSyncSkippedError) {
      cursors.cursor.lastError = err.message;
      return {
        result: {
          buckets: [],
          eventsParsed: 0,
          filesProcessed: 0,
          skipped: true,
          error: err.message,
        },
        cursors,
      };
    }
    throw err;
  }
}

export async function readCursorCliConfig(): Promise<unknown> {
  const path = cursorCliConfigPath();
  if (!existsSync(path)) return null;
  return JSON.parse(await readFile(path, 'utf8'));
}
