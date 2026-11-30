import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_QUOTA_PREFERENCES } from 'quotern-core/quota/shared/quota';
import { prepareQuotaShortcut } from './quota-desktop';

test('prepares restored and edited shortcuts for each desktop platform', () => {
  assert.deepEqual(prepareQuotaShortcut({ quotaShortcut: true }, {}, 'win32'),
    { enabled: true, accelerator: 'Control+Shift+U' });
  assert.deepEqual(prepareQuotaShortcut({ quotaShortcut: true }, undefined, 'darwin'),
    { enabled: true, accelerator: 'Command+Shift+U' });
  assert.deepEqual(prepareQuotaShortcut({ quotaShortcut: true, quotaShortcutAccelerator: 'Alt+Return' }, {}, 'win32'),
    { enabled: true, accelerator: 'Alt+Enter' });
  for (const [key, native] of [['numdec', 'NumpadDecimal'], ['numsub', 'NumpadSubtract'],
    ['nummult', 'NumpadMultiply'], ['numdiv', 'NumpadDivide'], ['numadd', 'numadd'], ['num1', 'num1'],
    ['MediaNextTrack', 'MediaTrackNext'], ['MediaPreviousTrack', 'MediaTrackPrevious']]) {
    assert.deepEqual(prepareQuotaShortcut(DEFAULT_QUOTA_PREFERENCES, { quotaShortcutAccelerator: `Control+${key}` }, 'win32'),
      { enabled: false, accelerator: `Control+${native}` });
  }
  assert.deepEqual(prepareQuotaShortcut({ quotaShortcut: true, quotaShortcutAccelerator: 'Super+U' }, {}, 'darwin'),
    { enabled: true, accelerator: 'Command+U' });
});

test('disabling without an edited key avoids a registration probe', () => {
  assert.deepEqual(prepareQuotaShortcut({ quotaShortcut: true, quotaShortcutAccelerator: 'U' }, { quotaShortcut: false }, 'win32'),
    { enabled: false, accelerator: null });
  assert.deepEqual(prepareQuotaShortcut({}, {}, 'win32'), { enabled: false, accelerator: null });
  assert.deepEqual(prepareQuotaShortcut({}, { quotaShortcut: false, quotaShortcutAccelerator: 'Alt+J' }, 'win32'),
    { enabled: false, accelerator: 'Alt+J' });
});

test('rejects invalid explicit settings and invalid keys before registration', () => {
  for (const patch of [{ quotaShortcut: 'true' }, { quotaShortcut: undefined },
    { quotaShortcutAccelerator: undefined }, { quotaShortcutAccelerator: 'U' },
    { quotaShortcut: false, quotaShortcutAccelerator: 'Command+U' }]) {
    assert.throws(() => prepareQuotaShortcut({}, patch, 'win32'), /QUOTA_SHORTCUT_INVALID/);
  }
  assert.throws(() => prepareQuotaShortcut({ quotaShortcut: true, quotaShortcutAccelerator: 'Command+U' }, {}, 'win32'), /QUOTA_SHORTCUT_INVALID/);
  assert.throws(() => prepareQuotaShortcut({}, null, 'win32'), /QUOTA_SHORTCUT_INVALID/);
});
