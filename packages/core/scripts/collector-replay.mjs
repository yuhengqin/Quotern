import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from 'node:test';
import { fileURLToPath } from 'node:url';
import { replayCatalog } from '../dist-test/test/fixtures/replay-catalog.js';
import report from './collector-replay-report.mjs';

const tests = Object.values(replayCatalog).flat();
const files = [...new Set(tests.map(([file]) => fileURLToPath(new URL(`../dist-test/test/${file}.test.js`, import.meta.url))))];
const testNamePatterns = tests.map(([, title]) => new RegExp('^' + title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'));
const home = await mkdtemp(join(tmpdir(), 'quotern-collector-tests-'));
try {
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData/Roaming'),
    LOCALAPPDATA: join(home, 'AppData/Local'), XDG_DATA_HOME: join(home, '.local/share'), XDG_CONFIG_HOME: join(home, '.config') });
  for (const key of Object.keys(process.env)) {
    if (/^(AI_USAGE_|TUD_|QUOTERN_)|^(CODEX_HOME|CLAUDE_CONFIG_DIR|GEMINI_HOME)$/.test(key)) delete process.env[key];
  }
  const stream = run({ files, testNamePatterns, concurrency: 4 });
  stream.on('test:fail', data => {
    process.exitCode = 1;
    console.error(data.name, data.details.error);
  });
  for await (const message of report(stream)) process.stdout.write(message);
} finally {
  await rm(home, { recursive: true, force: true });
}
