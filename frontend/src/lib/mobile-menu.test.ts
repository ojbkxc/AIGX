import assert from 'node:assert/strict';
import { test } from 'vitest';
import { mobileMenuOrder } from './mobile-menu.ts';

const rows = ['/','/pricing','/keys','/chat','/wallet','/logs','/dreamland','/my-orders','/profile']
  .map((key) => ({ key, end: key === '/' }));
const keys = (arr: readonly { key: string }[]) => arr.map(({ key }) => key);

test('ordinary mobile menu pins key customer actions and stays role filtered', () => {
  const { primary, more } = mobileMenuOrder(rows, false, '/');
  assert.deepEqual(keys(primary), ['/', '/chat', '/dreamland', '/keys', '/pricing', '/logs', '/wallet']);
  assert.deepEqual(keys(more), ['/my-orders', '/profile']);
  assert.equal(new Set([...keys(primary), ...keys(more)]).size, rows.length);
});

test('admin sees dashboard, chat and dreamland in order without duplicating the active conversation', () => {
  const adminRows = [...rows, ...['/agent', '/channels', '/routing', '/model-manage', '/settings'].map((key) => ({ key }))];
  const { primary, more } = mobileMenuOrder(adminRows, true, '/dreamland/conversation/1');
  assert.deepEqual(keys(primary), ['/', '/chat', '/dreamland', '/channels', '/model-manage', '/routing', '/logs', '/agent']);
  assert.ok(!keys(more).includes('/dreamland'));
  assert.ok(keys(more).includes('/settings'));
  assert.ok(!keys(mobileMenuOrder(adminRows.filter(({ key }) => key !== '/channels'), true, '/channels').primary).includes('/channels'));
});

test('hidden conversations stay hidden and the current nested page stays accessible', () => {
  const visible = rows.filter(({ key }) => key !== '/chat' && key !== '/dreamland');
  for (const admin of [false, true]) {
    const { primary, more } = mobileMenuOrder(visible, admin, '/profile/preferences');
    assert.equal(primary[0].key, '/');
    assert.ok(keys(primary).includes('/profile'));
    assert.ok(!keys(more).includes('/profile'));
    const hidden = mobileMenuOrder(visible, admin, '/dreamland/conversation/1');
    assert.deepEqual(keys([...hidden.primary, ...hidden.more]).sort(), keys(visible).sort());
  }
});
