/** Canonical channel order for full / staggered sync rounds. */
export const SYNC_SOURCE_IDS = [
  'claude',
  'codex',
  'cursor',
  'qoder',
  'trae',
  'gemini',
  'opencode',
  'deveco',
  'codearts-agent',
  'copilot',
  'muse',
  'antigravity',
  'openclaw',
  'autoclaw',
  'hermes',
  'zcode',
  'dsh',
  'kinetaios',
  'pi',
  'pi-desktop',
  'kimi',
  'roocode',
  'droid',
  'kiro',
  'cline',
  'amp',
  'qwen',
  'codebuddy',
  'workbuddy',
  'grok',
  'mimo',
  'every-code',
  'omp',
  'kilo-cli',
  'kilocode',
  'goose',
  'zed',
  'warp',
  'qwenwork',
  'command-code',
  'minimax-code',
  'wps-comate',
] as const;

export type SyncSourceId = (typeof SYNC_SOURCE_IDS)[number];

const SYNC_SOURCE_LOOKUP = new Map<string, SyncSourceId>([
  ...SYNC_SOURCE_IDS.map((id): [string, SyncSourceId] => [id, id]),
  ['deveco-code', 'deveco'],
  ['codearts', 'codearts-agent'],
  ['pidesktop', 'pi-desktop'],
  ['roo-code', 'roocode'],
  ['qwen-code', 'qwen'],
  ['grok-build', 'grok'],
  ['mimocode', 'mimo'],
  ['everycode', 'every-code'],
  ['kilo', 'kilo-cli'],
  ['kilo-code', 'kilocode'],
]);

/** Normalize a user-supplied source filter; null denotes an unknown source. */
export function normalizeSyncSource(
  raw: string | undefined | null,
): SyncSourceId | undefined | null {
  if (raw == null) return undefined;
  const value = raw.trim().toLowerCase();
  if (!value || value === 'all') return undefined;
  if (value === 'minimax' || value === 'mcode') return 'minimax-code';
  return SYNC_SOURCE_LOOKUP.get(value) ?? null;
}

/** Resolve the exact spellings accepted by direct sync callers. */
export function resolveDirectSyncSource(raw: string): SyncSourceId | undefined {
  if (raw === 'commandcode') return 'command-code';
  if (raw === 'wpscomate') return 'wps-comate';
  return SYNC_SOURCE_LOOKUP.get(raw);
}
