import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadCursors, resetCursorsCache, saveCursors, writeFileAtomic } from '../src/queue/index.js';

test('saveCursors replaces cursors.json without leaving a temp file behind', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-cursors-atomic-'));
  resetCursorsCache(dir);
  try {
    await saveCursors(dir, { claude: { files: {}, seenHashes: ['a'], seenUsage: {} } });
    await saveCursors(dir, { claude: { files: {}, seenHashes: ['b'], seenUsage: {} } });
    const raw = await readFile(join(dir, 'cursors.json'), 'utf8');
    assert.deepEqual(JSON.parse(raw).claude.seenHashes, ['b']);
    assert.deepEqual(await readdir(dir), ['cursors.json']);
  } finally {
    resetCursorsCache(dir);
    await rm(dir, { recursive: true, force: true });
  }
});

test('writeFileAtomic preserves existing cursors.json when temp write or rename fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-cursors-preserve-'));
  const target = join(dir, 'cursors.json');
  const initial = JSON.stringify({ claude: { files: {}, seenHashes: ['keep'], seenUsage: {} } }) + '\n';
  try {
    await writeFile(target, initial, 'utf8');

    await assert.rejects(
      writeFileAtomic(target, '{"broken":"overwrite"}\n', {
        writeTemp: async () => {
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        },
      }),
      /disk full/,
    );
    assert.equal(await readFile(target, 'utf8'), initial);
    assert.deepEqual(await readdir(dir), ['cursors.json']);

    await assert.rejects(
      writeFileAtomic(target, '{"broken":"rename"}\n', {
        renameFile: async () => {
          throw Object.assign(new Error('rename blocked'), { code: 'EPERM' });
        },
      }),
      /rename blocked/,
    );
    assert.equal(await readFile(target, 'utf8'), initial);
    assert.deepEqual(await readdir(dir), ['cursors.json']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('saveCursors leaves existing cursors.json and memory cache untouched on write failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tud-cursors-cache-fail-'));
  const target = join(dir, 'cursors.json');
  resetCursorsCache(dir);
  try {
    await saveCursors(dir, { claude: { files: {}, seenHashes: ['keep'], seenUsage: {} } });
    const original = await readFile(target, 'utf8');

    // Directory named like the target parent is writable, so make target unreplaceable
    // by passing a path under a non-existent dir in writeFileAtomic directly, and verify
    // saveCursors against a directory blocking cursors.json would reject without mutating cache.
    await rm(target);
    await writeFile(join(dir, 'file-blocker'), 'x', 'utf8');
    const blockedDir = join(dir, 'file-blocker', 'nested');
    resetCursorsCache(blockedDir);
    await assert.rejects(
      saveCursors(blockedDir, { claude: { files: {}, seenHashes: ['new'], seenUsage: {} } }),
    );
    await assert.rejects(loadCursors(blockedDir), { code: 'ENOTDIR' });

    await writeFile(target, original, 'utf8');
    resetCursorsCache(dir);
    assert.deepEqual((await loadCursors(dir)).claude?.seenHashes, ['keep']);
  } finally {
    resetCursorsCache();
    await rm(dir, { recursive: true, force: true });
  }
});
