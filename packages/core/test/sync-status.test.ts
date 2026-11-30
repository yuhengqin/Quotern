import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSyncStatus } from '../src/server/state.js';
import type { QueueBucket, TudConfig } from '../src/types.js';

const config: TudConfig = {
  deviceId: 'test', hostname: 'test', dataDir: '.', statsSince: '2026-01-01T00:00:00Z',
};

test('sync status counts each projected bucket once and preserves source-specific status', () => {
  let sourceReads = 0;
  const ids = ['pi', 'pi', 'pi-desktop', 'pidesktop', 'muse', 'cursor', 'unknown', 'command-code'];
  const rows: QueueBucket[] = ids.map((id, index) => ({
    get source() { sourceReads++; return id; },
    model: 'test', project: String(index), hour_start: config.statsSince,
    input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0, total_tokens: 0, conversation_count: 3,
  }));
  const { sources } = buildSyncStatus(config, rows, { claude: true, codex: false }, 'fixture error');
  assert.equal(sources.pi?.rows, 2);
  assert.equal(sources['pi-desktop']?.rows, 1);
  assert.equal(sources.muse?.rows, 1);
  assert.equal(sources.cursor?.rows, 1);
  assert.equal(sources.cursor?.status, 'skipped');
  assert.equal(sources.cursor?.error, 'fixture error');
  assert.equal(sources.claude?.rows, 0);
  assert.equal(sources.claude?.syncMode, 'hook');
  assert.equal(sources.codex?.hook, 'failed');
  assert.equal(sources.codex?.syncMode, 'poll');
  for (const unlisted of ['pidesktop', 'unknown', 'qwenwork', 'command-code', 'minimax-code']) {
    assert.equal(Object.hasOwn(sources, unlisted), false);
  }
  assert.equal(sourceReads, rows.length);
});
