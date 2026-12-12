import assert from 'node:assert/strict';
import test from 'node:test';
import { SYNC_SOURCE_IDS } from '../src/sync/sources.js';
import { replayCatalog, replayResults } from './fixtures/replay-catalog.js';

test('every sync source owns at least one unique collector replay', () => {
  assert.deepEqual(Object.keys(replayCatalog).sort(), [...SYNC_SOURCE_IDS].sort());
  const cases = Object.values(replayCatalog).flat();
  assert.equal(new Set(cases.map(c => JSON.stringify(c))).size, cases.length);
  for (const source of SYNC_SOURCE_IDS) assert.ok(replayCatalog[source].length > 0);
});

test('replay coverage requires a real pass from the registered file and case', () => {
  const coverage = replayResults({ fixture: [['source', 'reads history']] });
  for (const data of [
    { file: 'other.test.js', name: 'reads history' },
    { file: 'source.test.js', name: 'renamed' },
    { file: 'source.test.js', name: 'reads history', skip: true },
    { file: 'source.test.js', name: 'reads history', todo: 'unfinished' },
  ]) {
    coverage.pass(data);
    assert.equal(coverage.missing().length, 1);
  }
  coverage.pass({ file: 'source.test.js', name: 'reads history' });
  assert.deepEqual(coverage.missing(), []);
});
