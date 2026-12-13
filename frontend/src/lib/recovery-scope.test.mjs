import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scopedSettingsPatch } from './settings-form-scope.ts';
import { readPaymentReturn, walletPathWithoutReturn, walletOrderStatus } from './wallet-return.ts';

const rules = [
  { field: 'daily_limit', min: 0, integer: true },
  { field: 'threshold', min: 0, max: 100, divisor: 100 },
];
const saved = { daily_limit: '100', threshold: '80', max_request_body_mb: '25' };

test('saving quota patches only changed values in that form, never another card', () => {
  assert.deepEqual(scopedSettingsPatch({ ...saved, daily_limit: '120', max_request_body_mb: '80' }, saved, rules),
    { ok: true, data: { daily_limit: 120 } });
  assert.deepEqual(scopedSettingsPatch({ ...saved, threshold: '40', max_request_body_mb: '80' }, saved, rules),
    { ok: true, data: { threshold: 0.4 } });
  assert.deepEqual(scopedSettingsPatch({ ...saved, max_request_body_mb: '80' }, saved, rules), { ok: true, data: {} });
});

test('blank, fractional, and unsafe quota do not become writes; explicit zero remains valid', () => {
  for (const daily_limit of ['', '0.4', '9007199254740992', '-4']) {
    assert.deepEqual(scopedSettingsPatch({ ...saved, daily_limit }, saved, rules), { ok: false, field: 'daily_limit' });
  }
  assert.deepEqual(scopedSettingsPatch({ ...saved, daily_limit: '0' }, saved, rules), { ok: true, data: { daily_limit: 0 } });
});

test('return parameters cannot mark a payment paid or change unrelated URL state', () => {
  assert.equal(readPaymentReturn('?pay=success'), 'returned');
  assert.equal(readPaymentReturn('?pay=pending'), 'returned');
  assert.equal(readPaymentReturn('?pay=fail'), 'unconfirmed');
  assert.equal(readPaymentReturn('?pay=paid'), null);
  assert.equal(walletPathWithoutReturn('/wallet', '?a=3&pay=success&z=7', '#wallet-orders'), '/wallet?a=3&z=7#wallet-orders');
  assert.equal(walletOrderStatus('cancelled'), '已取消');
  assert.equal(walletOrderStatus('failed'), '支付失败');
  assert.equal(walletOrderStatus('unknown'), '状态未知');
});
