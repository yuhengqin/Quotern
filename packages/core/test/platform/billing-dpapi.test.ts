import test from 'node:test';
import assert from 'node:assert/strict';
import { protectBillingSecret, unprotectBillingSecret } from '../../src/quota/billing-store.js';

const synthetic = 'sessionKey=synthetic-secret-never-return';

test('Windows uses DPAPI ciphertext at rest and decrypts a synthetic secret without command-line secrets', { skip: process.platform !== 'win32' }, async () => {
  const protectedValue = await protectBillingSecret(synthetic);
  assert.equal(protectedValue.kind, 'dpapi'); assert.ok(!protectedValue.value.includes(synthetic));
  assert.equal(await unprotectBillingSecret(protectedValue), synthetic);
});
