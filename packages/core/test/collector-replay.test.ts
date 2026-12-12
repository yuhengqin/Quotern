import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseCommandCodeIncremental } from '../src/parsers/command-code.js';
import { resetCursorsCache } from '../src/queue/index.js';
import { syncClaude, syncCodex, syncCommandCode, syncGemini } from '../src/sync/index.js';
import { readUsageTrace } from '../src/usage-history.js';

const cases = [
  ['command-code', '.commandcode/projects/test/session.jsonl', syncCommandCode, 28],
  ['claude', '.claude/projects/demo/session.jsonl', syncClaude, 17],
  ['codex', '.codex/sessions/rollout-synthetic-session.jsonl', syncCodex, 510],
  ['gemini', '.gemini/tmp/demo/chats/session-1.jsonl', syncGemini, 15],
] as const;

async function isolate(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'quotern-replay-'));
  const env: Record<string, string> = { HOME: home, USERPROFILE: home, APPDATA: join(home, 'appdata'),
    XDG_CONFIG_HOME: join(home, '.config'), CLAUDE_CONFIG_DIR: join(home, '.claude'), GEMINI_HOME: join(home, '.gemini'),
    CODEX_HOME: join(home, '.codex'), AI_USAGE_CODEX_HOME: join(home, '.codex') };
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  });
  return home;
}

for (const [source, path, sync, expected] of cases) {
  test(`replay ${source} through sync after partial writes and cursor reloads`, async t => {
    const home = await isolate(t);
    const file = join(home, path);
    await mkdir(dirname(file), { recursive: true });
    const text = await readFile(new URL(`../../test/fixtures/usage-replay/${source}.jsonl`, import.meta.url), 'utf8');
    async function run(mode: 'incremental' | 'whole') {
      const dataDir = join(home, mode);
      const config = { dataDir, hostname: 'fixture', deviceId: 'fixture', statsSince: '2026-06-01T00:00:00.000Z' };
      await mkdir(dataDir);
      await writeFile(join(dataDir, 'config.json'), JSON.stringify(config));
      await writeFile(file, '');
      const poll = async () => {
        resetCursorsCache(dataDir);
        const result = await sync(dataDir, config);
        assert.equal(result.error, undefined);
        return result;
      };
      if (mode === 'incremental') {
        for (const line of text.trimEnd().split('\n')) {
          const cut = Math.floor(line.length / 2);
          await appendFile(file, line.slice(0, cut));
          assert.equal((await poll()).bucketsWritten, 0, 'partial record must be retried');
          await appendFile(file, line.slice(cut) + '\n');
          await poll();
        }
      } else {
        await writeFile(file, text);
        await poll();
      }
      assert.equal((await poll()).bucketsWritten, 0, 'unchanged file must not be re-billed');
      resetCursorsCache(dataDir);
      const trace = await readUsageTrace(dataDir, { all: true }, { now: new Date('2026-06-12T00:00:00Z') });
      assert.deepEqual(trace.issues.examples, []);
      assert.equal(trace.summary.tokens, expected, mode);
      assert.doesNotMatch(JSON.stringify(trace), /synthetic-|\/work\/|quotern-replay-/);
      const events = trace.records.flatMap(row => row.events);
      assert.equal(events.reduce((sum, event) => sum + event.tokens, 0), expected);
      assert.equal(events[0]?.project, 'replay-project');
      if (source === 'command-code') {
        assert.equal(events.length, 1, 'all streaming deltas belong to the first time bucket');
        assert.equal(events[0]?.parts.cached_input_tokens, 7);
        assert.equal(events[0]?.parts.output_tokens, 10);
      }
      if (source === 'codex') {
        assert.equal(trace.attribution.withAccountTokens, expected);
        assert.equal(events.find(event => event.kind === 'compaction')?.tokens, 330);
      }
      if (source === 'claude') {
        assert.equal(trace.attribution.withSessionTokens, expected);
        assert.equal(events[0]?.cacheWrite1hTokens, 2);
      }
      return { events, summary: trace.summary };
    }
    assert.deepEqual(await run('incremental'), await run('whole'));
  });
}

test('Command Code upgrades legacy dedup keys and accepts identifiers matching object properties', async t => {
  const home = await isolate(t);
  const file = join(home, '.commandcode/projects/demo/session.jsonl');
  await mkdir(dirname(file), { recursive: true });
  const line = (id: string, outputTokens: number) => JSON.stringify({ type: 'message', timestamp: '2026-06-09T10:00:00Z',
    message: { id, role: 'assistant', model: 'model-a' }, usage: { inputTokens: 5, outputTokens } }) + '\n';
  await writeFile(file, line('already-seen', 3) + line('__proto__', 2) + line('constructor', 4));
  const since = '2026-06-01T00:00:00Z';
  const first = await parseCommandCodeIncremental({ commandCode: { files: {}, seenHashes: ['already-seen'] } }, since);
  assert.equal(first.result.buckets[0]?.total_tokens, 16);
  await appendFile(file, line('already-seen', 5) + line('__proto__', 2) + line('constructor', 4));
  const second = await parseCommandCodeIncremental(JSON.parse(JSON.stringify(first.cursors)), since);
  assert.equal(second.result.buckets[0]?.total_tokens, 2);
  assert.equal(second.result.buckets[0]?.conversation_count, 0);
});
