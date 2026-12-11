import test from 'node:test';
import assert from 'node:assert/strict';
import { shareDimensions, shareCostState, shareSparkline } from './share-presentation.ts';

test('all share formats use the same design and export aspect, preserving the original PNG size', () => {
  for (const aspect of ['2:3', '1:1', '4:5', '9:16'] as const) {
    const size = shareDimensions(aspect);
    const [x, y] = aspect.split(':').map(Number);
    assert.ok(Math.abs(size.width / size.height - x / y) < 0.001);
    assert.ok(Math.abs(size.exportWidth / size.exportHeight - x / y) < 0.001);
    assert.equal(Math.max(size.exportWidth, size.exportHeight), 2048);
  }
  assert.equal(shareDimensions().exportWidth, 1365);
});

test('share cost distinguishes no evidence, entirely unpriced, partial and known zero', () => {
  assert.deepEqual(shareCostState(null), { kind: 'unknown', value: null });
  assert.deepEqual(shareCostState({ tokens: 20, unpricedTokens: 20, knownCostUsd: 0 }), { kind: 'unknown', value: null });
  assert.deepEqual(shareCostState({ tokens: 20, unpricedTokens: 10, knownCostUsd: 0.02 }), { kind: 'partial', value: 0.02 });
  assert.deepEqual(shareCostState({ tokens: 20, unpricedTokens: 0, knownCostUsd: 0 }), { kind: 'complete', value: 0 });
});

test('share graphics use only ordered buckets matching the visible metric', () => {
  assert.equal(shareSparkline([0, 0], 0), null);
  assert.equal(shareSparkline([4, 3], 4), null);
  assert.equal(shareSparkline([4, 3], null), null);
  assert.equal(shareSparkline([4, 0, 2], 6), 'M0 8 L60 48 L120 28');
  assert.equal(shareSparkline([2, 0, 4], 6), 'M0 28 L60 48 L120 8');
});
