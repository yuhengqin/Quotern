import { TOKEN_FIELDS, isUsageRef, validRequestFact } from './pricing/request-pricing.js';

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): value is ObjectValue => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string';
const number = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const stamp = (value: unknown) => text(value) && Number.isFinite(Date.parse(value));
function requireValid(valid: unknown): asserts valid { if (!valid) throw new Error('invalid stored structure'); }
const map = (value: unknown, valid: (item: unknown) => boolean): boolean => object(value) && Object.values(value).every(valid);
const optional = (value: ObjectValue, keys: string[], valid: (item: unknown) => boolean) => keys.every(key => value[key] === undefined || valid(value[key]));
const tokens = (value: unknown) => object(value) && TOKEN_FIELDS.every(key => number(value[key]));
const ordinal = (value: unknown) => number(value) && Number.isSafeInteger(value);
const codexTotals = (value: unknown) => object(value) && Object.entries(value).every(([key, counters]) =>
  key.startsWith('model:') && object(counters) && Object.entries(counters).every(([name, amount]) =>
    [...TOKEN_FIELDS, 'cache_read_input_tokens', 'cache_write_input_tokens', 'total_tokens'].includes(name) && number(amount)));
const event = (value: unknown) => object(value) && text(value.source) && text(value.sessionId) && text(value.id) && stamp(value.timestamp)
  && optional(value, ['parentId', 'model', 'projectLabel', 'projectId', 'replayKey', 'turnId', 'agentRole', 'agentNickname'], text)
  && optional(value, ['seq', 'durationMs', 'ttftMs', 'outputTokens'], number);
const operation = (value: unknown) => object(value)
  && text(value.kind) && ['read', 'scan', 'edit', 'command', 'other', 'result'].includes(value.kind)
  && text(value.tool)
  && optional(value, ['targetKey', 'targetLabel', 'outputFingerprint', 'dispatchSessionId', 'projectKey'], text)
  && optional(value, ['commandKind'], item => item === 'test' || item === 'commit')
  && optional(value, ['exitCode'], Number.isSafeInteger)
  && optional(value, ['commit'], item => typeof item === 'string' && /^[0-9a-f]{7,64}$/.test(item))
  && optional(value, ['generated'], item => typeof item === 'boolean')
  && optional(value, ['outputChars'], number)
  && optional(value, ['dispatchSource'], item => item === 'codex' || item === 'antigravity');
const responseHash = (value: unknown) => text(value) && /^[a-f0-9]{64}$/.test(value);
const billing = (value: unknown) => object(value) && text(value.service) && ['subscription', 'api', 'unknown'].includes(String(value.mode))
  && ['recorded', 'unknown'].includes(String(value.evidence)) && (value.accountRef === null || text(value.accountRef));
const observation = (row: unknown) => event(row) && object(row) && text(row.model) && number(row.tokens) && typeof row.usageKnown === 'boolean'
  && (row.costUsd === null || number(row.costUsd)) && ['recorded', 'estimated', 'unknown'].includes(String(row.costKind))
  && billing(row.billing)
  && optional(row, ['tokenParts', 'estimatedTokenParts'], tokens) && optional(row, ['pricingFact'], validRequestFact)
  && optional(row, ['codexCompactionId', 'codexCoveredResponseId', 'codexReleaseReplayKey'], responseHash)
  && optional(row, ['context'], context => object(context) && (context.usedTokens === null || number(context.usedTokens)) && (context.limitTokens === null || number(context.limitTokens)) && stamp(context.observedAt));
const responseObservation = (value: unknown) => object(value) && responseHash(value.id) && observation(value.event)
  && object(value.event) && value.event.source === 'codex' && value.event.codexCompactionId === value.id
  && optional(value, ['threadUsage'], tokens);
const responseState = (value: unknown) => object(value) && map(value.pending, responseObservation)
  && Object.entries(value.pending as ObjectValue).every(([id, item]) => responseHash(id) && object(item) && item.id === id)
  && Array.isArray(value.markers) && value.markers.every(responseHash) && optional(value, ['latest'], responseObservation);

/** Check fields consumed by history materialization before creating a restore directory. */
export function validateBackupSessions(value: ObjectValue, source: string): void {
  requireValid(Number.isInteger(value.version) && Number(value.version) >= 3 && Number(value.version) <= 13 && value.source === source && typeof value.complete === 'boolean' && object(value.files));
  for (const file of Object.values(value.files)) {
    requireValid(object(file) && object(file.context) && text(file.context.sessionId) && typeof file.complete === 'boolean'
      && ['size', 'mtimeMs', 'ino', 'offset'].every(key => number(file[key])) && text(file.guard));
    requireValid(optional(file.context, ['parentId', 'projectLabel', 'observationModel', 'insightTurnId', 'insightModel'], text));
    requireValid(optional(file, ['usageRevision', 'commandRevision', 'titleRevision'], ordinal));
    requireValid(optional(file.context, ['observationCodexOrdinal'], ordinal));
    requireValid(optional(file.context, ['observationCodexSnapshot'], text));
    requireValid(optional(file.context, ['observationCodexSessionRef'], isUsageRef));
    requireValid(optional(file.context, ['observationCodexTotals'], codexTotals));
    requireValid(optional(file.context, ['observationCodexResponses'], responseState));
    requireValid(optional(file.context, ['observationCodexBilling'], billing));
    requireValid(map(file.messages, row => event(row) && object(row) && ['user', 'assistant'].includes(String(row.role))));
    requireValid(optional(file, ['timings'], rows => map(rows, row => event(row) && object(row) && ['user', 'activity', 'task-start', 'task-end', 'task-abort'].includes(String(row.kind)))));
    requireValid(optional(file, ['evidence'], rows => map(rows, row => event(row) && object(row) && ['metadata', 'request', 'turn', 'tool', 'tool-result', 'retry', 'error', 'compaction', 'coverage'].includes(String(row.kind))
      && optional(row, ['operation'], operation))));
    requireValid(optional(file, ['titles'], rows => map(rows, row => object(row) && text(row.title) && number(row.priority))));
    requireValid(optional(file, ['observations'], rows => map(rows, observation)));
  }
}

/** Cursor slots are extensible, but consumed map/array containers must have their declared shape. */
export function validateBackupCursors(value: ObjectValue): void {
  const objectMaps = new Set(['files', 'fileOffsets', 'updateOffsets', 'messages', 'sessionIndex', 'ledgerTotals', 'sessionTotals', 'threadTotals', 'sessionSnapshots', 'sqliteSessions', 'seenUsage', 'seenTurns', 'profiles']);
  const numberMaps = new Set(['databases', 'dbMtimes', 'ledgerReadings', 'ideWatermarks', 'extFileMtimes']);
  const stringLists = new Set(['deferredBuckets', 'seenHashes', 'seenIds', 'seenMessageIds', 'extSeenIds', 'seenSessions', 'unfinishedIds']);
  for (const slot of Object.values(value)) {
    requireValid(object(slot));
    for (const [key, field] of Object.entries(slot)) {
      if (objectMaps.has(key)) requireValid(map(field, object));
      if (numberMaps.has(key)) requireValid(map(field, number));
      if (stringLists.has(key)) requireValid(Array.isArray(field) && field.every(text));
      if (['files', 'fileOffsets', 'updateOffsets'].includes(key)) for (const entry of Object.values(field as ObjectValue)) {
        requireValid(object(entry) && optional(entry, ['offset', 'inode', 'ino', 'size', 'mtimeMs', 'lastIndex', 'lastLine', 'tokenCountSeen'], number));
        if (slot === value.codex) {
          requireValid(optional(entry, ['accountRef'], isUsageRef));
          requireValid(optional(entry, ['replayOnReturn'], flag => flag === true));
        }
        if (slot === value.claude) requireValid(optional(entry, ['streamRevision'], ordinal));
      }
      if (slot === value.claude && key === 'seenUsage') requireValid(map(field, item => object(item) && optional(item, ['model'], text)));
      if (key === 'messages') requireValid(map(field, item => object(item) && tokens(item.lastTotals)));
    }
  }
}

const configStamp = (value: unknown) => text(value) && value.length <= 40 && stamp(value);
export function safeConfig(value: unknown): Record<string, unknown> {
  if (!object(value) || !configStamp(value.statsSince) || value.localCollectSince !== undefined && !configStamp(value.localCollectSince)
    || value.coveredBeforeBackfill !== undefined && !configStamp(value.coveredBeforeBackfill)
    || value.lastSyncAt !== undefined && value.lastSyncAt !== null && !configStamp(value.lastSyncAt)) throw new Error('BACKUP_INVALID');
  return Object.fromEntries(['statsSince', 'localCollectSince', 'coveredBeforeBackfill', 'lastSyncAt'].filter(key => value[key] !== undefined).map(key => [key, value[key]]));
}
