import { basename } from 'node:path';
import type { SyncSourceId } from '../../src/sync/sources.js';

type Replay = readonly [file: string, title: string];
const syncCase = (source: string): Replay => ['collector-replay', `replay ${source} through sync after partial writes and cursor reloads`];

// Index actual native-format fixtures, including SQLite and compressed logs.
// A format label is not evidence that a specific upstream release was tested.
export const replayCatalog = {
  claude: [syncCase('claude'), ['claude-desktop', 'parseClaudeIncremental reads Desktop local-agent JSONL'],
    ['collector-replay', 'Claude retains the request model when a later streaming fragment omits it'],
    ['collector-replay', 'Claude attributes a later model even if no measured tokens grew'],
    ['collector-replay', 'Claude model updates only move the matching request across a mixed bucket'],
    ['collector-replay', 'Claude updates one of two unknown requests and resumes a cursor written without a model'],
    ['collector-replay', 'Claude late partial cache write evidence keeps the recorded duration and fee'],
    ['collector-replay', 'Claude combines disjoint TTL evidence only within the known cache write total'],
    ['collector-replay', 'Claude upgrades consumed fragments without recharging unkeyed or offline records'],
    ['claude-upgrade', 'Claude upgrades restore mixed models from released whole and split request records'],
    ['claude-upgrade', 'Claude upgrades restore mixed cache durations after an older migration'],
    ['claude-upgrade', 'Claude upgrades leave conflicting request evidence and unexplained balances intact'],
    ['claude-upgrade', 'Claude upgrades a returning release file before charging its unread tail'],
    ['claude-upgrade', 'A parser-only read cannot mark an unreconciled Claude cursor as upgraded'],
    ['claude-upgrade', 'Claude release recovery requires consistent session evidence to restore missing amounts'],
    ['collector-replay', 'Claude upgrade leaves buckets without matching request evidence intact']],
  codex: [syncCase('codex'), ['codex', 'Codex restores service tier from an old cursor prefix and bills split reasoning once'],
    ['codex-compressed', 'Codex archived session upgrade keeps distinct calls and offline history in plain and zstd logs'],
    ['codex-compressed', 'Offline Codex archives require both replay hashes for explicit zeroes and totals'],
    ['codex-compressed', 'Codex reconciles v1.1.3 archives and already duplicated 7b41e96 snapshots while offline'],
    ['codex-compaction', 'compaction preserves cumulative baseline and request-local model'],
    ['collector-replay', 'old session projections are upgraded per available file, including a log that reappears later']],
  cursor: [['cursor', 'parseCursorCsv maps columns by header name'], ['cursor', 'recordsToBuckets aggregates into half-hour UTC buckets']],
  qoder: [['qoder-trae-collectors', 'parseQoderIncremental reads IDE local.db with collector split']],
  trae: [['qoder-trae-collectors', 'trae decrypt + parseTraeIncremental via env decrypted db'],
    ['trae-account-usage', 'absolute snapshots retract moved/removed buckets and replace legacy global rows while preserving CN']],
  gemini: [syncCase('gemini'), ['p0-parsers', 'parseGeminiIncremental aggregates cumulative session tokens']],
  opencode: [['p0-parsers', 'parseOpencodeIncremental reads sqlite and is rewrite-safe'],
    ['p0-parsers', 'parseOpencodeIncremental counts v2 session_message calls once'],
    ['p0-parsers', 'parseOpencodeIncremental reads v2 messages without session_v2']],
  deveco: [['deveco', 'DevEco reads real-shaped usage and ignores session totals and zero-token messages'],
    ['deveco', 'DevEco counts projected calls and compaction once, with isolated OpenCode cursors']],
  'codearts-agent': [['codearts-agent', 'CodeArts Agent prefers valid v2 rows over legacy rows without double counting and avoids timestamp poisoning']],
  copilot: [['p0-parsers', 'parseCopilotIncremental reads session.shutdown modelMetrics']],
  muse: [['muse', 'Muse replay, partial tail, rewrite and late metadata preserve totals']],
  antigravity: [['antigravity', 'parseAntigravityIncremental bills delta context for CLI + IDE collectors'],
    ['antigravity', 'parseAntigravityIncremental resumes after append (trailing newline safe)']],
  openclaw: [['p1-parsers', 'parseOpenclawIncremental subtracts cache from input']],
  autoclaw: [['p1-parsers', 'parseAutoclawIncremental reads openclaw-style sessions']],
  hermes: [['p1-parsers', 'parseHermesIncremental emits session snapshot deltas']],
  zcode: [['p1-parsers', 'parseZcodeIncremental fallback accepts renamed providerId'],
    ['p1-parsers', 'parseZcodeIncremental reads model_usage table and dedupes']],
  dsh: [['dsh', 'parseDshIncremental parses usage, model, project from zstd sessions'],
    ['dsh', 'parseDshIncremental reads plain JSONL and falls back to request/header model'],
    ['dsh', 'parseDshIncremental parses session.v3.jsonl.zstd with reasoning tokens']],
  kinetaios: [['kinetaios', 'parseKinetaiosIncremental reads cost_log with model/cwd join + reported cost']],
  pi: [['p1-parsers', 'parsePiIncremental uses entry.id dedup and cacheWrite']],
  'pi-desktop': [['pi-desktop', 'PI-Desktop reads turns per operation and stays incremental'],
    ['pi-desktop', 'PI-Desktop falls back to the turn rollup and honours the collect window']],
  kimi: [['p1-parsers', 'parseKimiIncremental prefers kimi-code step.end']],
  roocode: [['p1-parsers', 'parseRoocodeIncremental reads ui_messages and skips zero placeholders']],
  droid: [['p1-parsers', 'parseDroidIncremental cumulative delta on settings']],
  kiro: [['p1-parsers', 'parseKiroIncremental estimates tokens from cli session jsonl']],
  cline: [['p2-parsers', 'parseClineIncremental reads api_req_started token columns'],
    ['p2-parsers', 'parseClineIncremental reads current SDK session metrics incrementally']],
  amp: [['p2-parsers', 'parseAmpIncremental reads usageLedger events']],
  qwen: [['p2-parsers', 'parseQwenIncremental subtracts cached and thoughts from usageMetadata']],
  codebuddy: [['p2-parsers', 'parseCodebuddyIncremental reads App / extension history messages'],
    ['p2-parsers', 'parseCodebuddyIncremental prefers statsSnapshot over lastStep usage'],
    ['p2-parsers', 'parseCodebuddyIncremental falls back to lastStep when snapshot is empty']],
  workbuddy: [['p2-parsers', 'parseWorkbuddyIncremental subtracts cacheRead and cacheCreate from prompt'],
    ['p2-parsers', 'parseWorkbuddyIncremental sqlite fallback uses queried cwd']],
  grok: [['p2-parsers', 'parseGrokBuildIncremental diffs updates.jsonl high-water marks']],
  mimo: [['p2-parsers', 'parseMimoIncremental keeps mimo rows and drops anthropic mirror']],
  'every-code': [['p2-parsers', 'parseEveryCodeIncremental emits cumulative token_count deltas']],
  omp: [['longtail-parsers', 'parseOmpIncremental uses entry.id dedup and cacheWrite']],
  'kilo-cli': [['longtail-parsers', 'parseKiloCliIncremental reads sqlite message tokens']],
  kilocode: [['longtail-parsers', 'parseKilocodeIncremental reads ui_messages via AI_USAGE_KILOCODE_ROOTS']],
  goose: [['longtail-parsers', 'parseGooseIncremental diffs accumulated_* session totals']],
  zed: [['longtail-parsers', 'parseZedIncremental reads plaintext json thread blobs']],
  warp: [['warp', 'parseWarpIncremental emits conversation deltas from sqlite']],
  qwenwork: [['qwenwork', 'second run is idempotent and only bills newly appended turns']],
  'command-code': [syncCase('command-code'),
    ['collector-replay', 'Command Code upgrades legacy dedup keys and accepts identifiers matching object properties']],
  'minimax-code': [['minimax-code', 'MiniMax Code reads shared mcode/desktop usage projection incrementally'],
    ['minimax-code', 'MiniMax Code falls back to legacy message usage without a projection table']],
  'wps-comate': [['wps-comate', 'parseWpsComateIncremental collects assistant usage with project attribution'],
    ['wps-comate', 'parseWpsComateIncremental handles truncated files without double counting']],
} satisfies Record<SyncSourceId, [Replay, ...Replay[]]>;

export function replayResults(catalog: Record<string, readonly Replay[]> = replayCatalog) {
  const missing = new Map(Object.entries(catalog).flatMap(([source, tests]) =>
    tests.map(([file, name]) => [JSON.stringify([file + '.test.js', name]), { source, file, name }] as const)));
  return {
    pass(data: { file?: string; name: string; skip?: boolean | string; todo?: boolean | string }) {
      if (data.file && !data.skip && !data.todo) missing.delete(JSON.stringify([basename(data.file), data.name]));
    },
    missing: () => [...missing.values()],
  };
}
