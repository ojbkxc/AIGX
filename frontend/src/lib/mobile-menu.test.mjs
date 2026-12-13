import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mobileMenuOrder } from './mobile-menu.ts';

const rows = ['/','/pricing','/keys','/chat','/wallet','/logs','/dreamland','/my-orders','/profile']
  .map((key) => ({ key, end: key === '/' }));
const keys = (arr) => arr.map(({ key }) => key);

test('ordinary mobile menu pins key customer actions and stays role filtered', () => {
  const { primary, more } = mobileMenuOrder(rows, false, '/');
  assert.deepEqual(keys(primary), ['/', '/chat', '/keys', '/pricing', '/logs', '/wallet']);
  assert.deepEqual(keys(more), ['/dreamland', '/my-orders', '/profile']);
  assert.equal(new Set([...keys(primary), ...keys(more)]).size, rows.length);
});

test('admin keeps ops close; current nested page is reachable even when not pinned', () => {
  const adminRows = [...rows, ...['/agent', '/channels', '/routing', '/model-manage', '/settings'].map((key) => ({ key }))];
  const { primary, more } = mobileMenuOrder(adminRows, true, '/dreamland/conversation/1');
  assert.deepEqual(keys(primary), ['/', '/channels', '/model-manage', '/routing', '/logs', '/agent', '/dreamland']);
  assert.ok(!keys(more).includes('/dreamland'));
  assert.ok(keys(more).includes('/settings'));
  assert.ok(!keys(mobileMenuOrder(adminRows.filter(({ key }) => key !== '/channels'), true, '/channels').primary).includes('/channels'));
});
