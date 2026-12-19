import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Where an Electron app keeps its data under `home`, per platform.
 *
 * Mirrors `appSupportBase()` / `claudeDesktopAppSupportRoots()` in
 * `src/paths.ts`. Fixtures that hard-code the macOS
 * `~/Library/Application Support` layout only ever exercise the darwin branch,
 * so they fail on Linux and Windows even though the parser is fine there.
 */
export function appSupportDir(home: string, ...segments: string[]): string {
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support', ...segments);
  }
  if (process.platform === 'win32') {
    return join(home, 'AppData', 'Roaming', ...segments);
  }
  return join(home, '.config', ...segments);
}

/**
 * Point every home-derived lookup in `src/paths.ts` at `home`, and return a
 * function that restores the previous environment.
 *
 * `HOME` / `USERPROFILE` cover `os.homedir()`. The XDG and Windows AppData bases
 * matter too: `appSupportBase()`, `claudeDesktopAppSupportRoots()` and the
 * `~/.local/share` lookups read them *before* falling back to the home
 * directory, so without pinning them a fixture still resolves to the real user
 * profile on Windows, and on any Linux box that exports them.
 */
export function pinHomeEnv(home: string): () => void {
  const pinned: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
  };
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(pinned)) {
    previous.set(name, process.env[name]);
    process.env[name] = value;
  }
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

/**
 * Per-agent path overrides in `src/paths.ts` and `src/parsers/*`. Each one wins
 * over the home directory, so a developer who exports any of them would have
 * their real transcripts scanned by a test that only pinned `HOME`.
 *
 * Add new entries here when a parser gains its own override.
 */
const AGENT_PATH_OVERRIDE_ENV = [
  'AI_USAGE_CLINE_ROOTS',
  'AI_USAGE_CODEX_HOME',
  'AI_USAGE_DEVECO_HOME',
  'AI_USAGE_EVERY_CODE_HOME',
  'AI_USAGE_KILOCODE_ROOTS',
  'AI_USAGE_OMP_AGENT_DIR',
  'AI_USAGE_VSCODE_ROOTS',
  'AI_USAGE_WARP_DB',
  'AI_USAGE_ZED_DB',
  'AMP_DATA_DIR',
  'AUTOCLAW_STATE_DIR',
  'CLINE_DATA_DIR',
  'CLINE_DIR',
  'CLINE_SESSION_DATA_DIR',
  'CLAUDE_CONFIG_DIR',
  'CODEARTS_AGENT_DB',
  'CODEARTS_DATA_HOME',
  'CODEBUDDY_APP_SESSIONS_DB',
  'CODEBUDDY_EXTENSION_ROOTS',
  'CODEBUDDY_GENIE_HISTORY_ROOTS',
  'CODEBUDDY_HOME',
  'CODEX_HOME',
  'CODE_HOME',
  'COPILOT_HOME',
  'CURSOR_STATE_DB_PATH',
  'DROID_SESSIONS_DIR',
  'FACTORY_DIR',
  'GEMINI_HOME',
  'HERMES_HOME',
  'KILO_CLI_DB',
  'KILO_HOME',
  'KIMI_CODE_HOME',
  'KIMI_DESKTOP_HOME',
  'KIMI_HOME',
  'KIRO_CLI_DB_PATH',
  'KIRO_CLI_SESSIONS_DIR',
  'KIRO_HOME',
  'MIMO_DB_PATH',
  'MIMO_HOME',
  'MINIMAX_CODE_HOME',
  'MINIMAX_DATA_DIR',
  'MAVIS_DATA_DIR',
  'MUSE_DATA_DIR',
  'MUSE_SESSIONS_DIR',
  'OMP_HOME',
  'OPENCLAW_STATE_DIR',
  'OPENCODE_HOME',
  'PI_CODING_AGENT_DIR',
  'PI_DESKTOP_HOME',
  'QUOTERN_DEVECO_HOME',
  'QWEN_TMP_DIR',
  'TRAE_CN_HOME',
  'TRAE_HOME',
  'WPS_COMATE_HOME',
  'ZCODE_HOME',
] as const;

/**
 * Sandbox a whole sync round: `pinHomeEnv(home)` plus every per-agent override
 * cleared, so the only agent data reachable is what the test seeded under
 * `home`.
 *
 * Tests that drive `syncAll` / `syncAllStaggered` need this. Without it they
 * walk the developer's real `~/.claude`, `~/.codex`, … — slow (a 500 MB
 * transcript tree takes ~60 s), non-deterministic (the result depends on which
 * agents that machine has installed) and, once Cursor's `state.vscdb` is
 * present, the cursor channel will read its access token and hit cursor.com for
 * real, because the fetch throttle only kicks in once `lastSyncAt` exists and a
 * fresh temp dataDir has none.
 */
export function isolateAgentHome(home: string): () => void {
  const restoreHome = pinHomeEnv(home);
  const previous = new Map<string, string | undefined>();
  for (const name of AGENT_PATH_OVERRIDE_ENV) {
    previous.set(name, process.env[name]);
    delete process.env[name];
  }
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    restoreHome();
  };
}

/** One assistant turn in a Claude Code CLI transcript under `home`. */
export const SEEDED_CLAUDE = {
  model: 'claude-sonnet-4-6',
  project: 'app',
  inputTokens: 100,
  outputTokens: 20,
  events: 1,
};

export async function seedClaudeSession(home: string): Promise<void> {
  const projectDir = join(home, '.claude', 'projects', '-Users-dev-app');
  await mkdir(projectDir, { recursive: true });
  const line = JSON.stringify({
    type: 'assistant',
    timestamp: '2026-06-09T20:46:30.000Z',
    requestId: 'req_seed_claude',
    message: {
      id: 'msg_seed_claude',
      model: SEEDED_CLAUDE.model,
      usage: {
        input_tokens: SEEDED_CLAUDE.inputTokens,
        output_tokens: SEEDED_CLAUDE.outputTokens,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  });
  await writeFile(join(projectDir, 'session.jsonl'), `${line}\n`, 'utf8');
}

/** One readable Codex turn with a single token_count event. */
export const SEEDED_CODEX = {
  sessionId: 'seed-codex-1',
  model: 'gpt-5.4',
  inputTokens: 50,
  outputTokens: 10,
  events: 1,
};

export async function seedCodexSession(home: string, started = new Date('2026-06-09T20:46:00Z')): Promise<void> {
  const timestamp = started.toISOString();
  const sessionsDir = join(home, '.codex', 'sessions', ...timestamp.slice(0, 10).split('-'));
  await mkdir(sessionsDir, { recursive: true });
  const lines = [
    JSON.stringify({
      type: 'session_meta',
      timestamp,
      payload: { id: SEEDED_CODEX.sessionId, cwd: '/Users/dev/app' },
    }),
    JSON.stringify({
      type: 'turn_context',
      timestamp,
      payload: { model: SEEDED_CODEX.model },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp,
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Return the word four.' }] },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: new Date(started.getTime() + 1000).toISOString(),
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'four' }] },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: new Date(started.getTime() + 30_000).toISOString(),
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: SEEDED_CODEX.inputTokens,
            cached_input_tokens: 0,
            output_tokens: SEEDED_CODEX.outputTokens,
            reasoning_output_tokens: 0,
            total_tokens: SEEDED_CODEX.inputTokens + SEEDED_CODEX.outputTokens,
          },
          model: SEEDED_CODEX.model,
        },
      },
    }),
  ];
  await writeFile(join(sessionsDir, 'rollout-seed.jsonl'), `${lines.join('\n')}\n`, 'utf8');
}
