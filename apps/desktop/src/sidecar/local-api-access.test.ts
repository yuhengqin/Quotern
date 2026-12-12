import assert from 'node:assert/strict';
import test from 'node:test';
import { allowsLocalApiRequest } from './local-api-access';

test('dataset reads stay scoped to windows permitted to read sync status', () => {
  const path = '/functions/tud-usage-dataset';
  for (const label of ['main', 'tray', 'reference-session-4', 'reference-pricing-1', 'pet']) {
    assert.equal(allowsLocalApiRequest(label, path, 'GET'), ['main', 'tray'].includes(label));
  }
  assert.equal(allowsLocalApiRequest('tray', path, 'POST'), false);
});

const pricing = '/functions/tud-local-admin/pricing';

test('a pricing reference window can read, save, and recalculate manual prices', () => {
  for (const method of ['GET', 'POST']) {
    assert.equal(allowsLocalApiRequest('reference-pricing-3', pricing, method), true);
    assert.equal(allowsLocalApiRequest('reference-pricing-3', pricing + '/recalculation', method), true);
  }
});

test('pricing reference access stays scoped to the pricing endpoints and methods', () => {
  assert.equal(allowsLocalApiRequest('reference-pricing-3', pricing, 'DELETE'), false);
  assert.equal(allowsLocalApiRequest('reference-pricing-3', pricing + '/other', 'GET'), false);
  assert.equal(allowsLocalApiRequest('reference-pricing-3', '/functions/tud-local-admin/backup', 'GET'), false);
  for (const window of ['reference-session-4', 'tray']) {
    assert.equal(allowsLocalApiRequest(window, pricing, 'GET'), false);
    assert.equal(allowsLocalApiRequest(window, pricing, 'POST'), false);
  }
  assert.equal(allowsLocalApiRequest('reference-session-4', '/functions/tud-session-actions', 'POST'), true);
  for (const path of [
    '/functions/tud-usage-summary',
    '/functions/tud-account-usage-summary',
    '/functions/tud-usage-daily',
    '/functions/tud-usage-hourly',
    '/functions/tud-usage-model-breakdown',
    '/functions/tud-usage-trend',
    '/functions/tud-usage-report',
    '/functions/tud-agent/activity',
    '/functions/tud-agent-activity',
    '/functions/tud-quota',
  ]) {
    assert.equal(allowsLocalApiRequest('tray', path, 'GET'), true);
    assert.equal(allowsLocalApiRequest('reference-session-4', path, 'GET'), path.startsWith('/functions/tud-usage-'));
  }
  assert.equal(allowsLocalApiRequest('reference-session-4', '/functions/tud-agent/activity', 'GET'), false);
  assert.equal(allowsLocalApiRequest('reference-session-4', '/functions/tud-agent-activity', 'GET'), false);
  assert.equal(allowsLocalApiRequest('reference-session-4', '/functions/tud-quota', 'GET'), false);
  assert.equal(allowsLocalApiRequest('reference-pricing-3', '/functions/tud-agent/activity', 'GET'), false);
  assert.equal(allowsLocalApiRequest('tray', '/functions/tud-ensure-local-range', 'POST'), true);
  assert.equal(allowsLocalApiRequest('tray', '/functions/tud-usage-trend', 'POST'), false);
  assert.equal(allowsLocalApiRequest('tray', '/functions/tud-session-actions', 'POST'), false);
  assert.equal(allowsLocalApiRequest('tray', '/functions/tud-local-admin/backup', 'GET'), false);
});
