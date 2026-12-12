import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { syncAllStaggered } from '../src/sync/index.js';
import { SYNC_SOURCE_IDS } from '../src/sync/sources.js';
import type { TudConfig } from '../src/types.js';
import {
  isolateAgentHome,
  SEEDED_CLAUDE,
  SEEDED_CODEX,
  seedClaudeSession,
  seedCodexSession,
} from './platform-fixtures.js';

function baseConfig(dataDir: string): TudConfig {
  return {
    deviceId: '550e8400-e29b-41d4-a716-446655440000',
    statsSince: '2026-01-01T00:00:00.000Z',
    hostname: 'test',
    dataDir,
    serverPort: 8252,
    lastSyncAt: null,
  };
}

test('syncAllStaggered visits sources with gaps and skips missing installs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-stagger-'));
  // Sandboxed home: only the two sources seeded below exist. Without this the
  // round walks the developer's real ~/.claude, ~/.codex, … — which made this
  // one case ~58s on a 500MB transcript tree, and left "how many sources were
  // skipped" a property of that machine rather than of the code under test.
  const home = await mkdtemp(join(tmpdir(), 'tud-stagger-home-'));
  const restoreEnv = isolateAgentHome(home);
  try {
    await seedClaudeSession(home);
    await seedCodexSession(home);

    const seen: string[] = [];
    // Observe scheduled waits directly. Filesystem and scheduler latency can
    // exceed the configured gap even when no delay was requested.
    const gapMs = 41;
    const timers = t.mock.method(globalThis, 'setTimeout');
    const countGaps = () => timers.mock.calls.filter(call => call.arguments[1] === gapMs).length;
    const gapsBefore: number[] = [];

    const results = await syncAllStaggered(dir, baseConfig(dir), {
      gapMs,
      onSourceDone: async (result) => {
        gapsBefore.push(countGaps());
        seen.push(result.source);
      },
    });

    assert.equal(results.length, SYNC_SOURCE_IDS.length);
    assert.equal(seen.length, SYNC_SOURCE_IDS.length);
    assert.deepEqual(
      seen,
      SYNC_SOURCE_IDS.map((id) => id),
    );

    const bySource = new Map(results.map((r) => [r.source, r]));
    assert.equal(bySource.get('claude')?.eventsParsed, SEEDED_CLAUDE.events);
    assert.equal(bySource.get('codex')?.eventsParsed, SEEDED_CODEX.events);

    // Everything else has nothing to read under the sandboxed home, so no
    // channel may invent events. This is what actually guards the round.
    const unexpected = results.filter(
      (r) => r.source !== 'claude' && r.source !== 'codex' && r.eventsParsed > 0,
    );
    assert.deepEqual(
      unexpected.map((r) => `${r.source}:${r.eventsParsed}`),
      [],
      'only the seeded sources may report events',
    );

    assert.ok(results.some(result => result.skipped), 'sandbox must leave at least one source skipped');
    let expected = 0;
    for (const [index, result] of results.entries()) {
      assert.equal(gapsBefore[index], expected, 'scheduled gaps before ' + result.source);
      if (!result.skipped && index < results.length - 1) expected++;
    }
    assert.equal(countGaps(), expected, 'no additional gap after the final source');
  } finally {
    restoreEnv();
    await rm(dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});
