import assert from 'node:assert/strict';
import { test } from 'vitest';
import { searchDestination } from './search-destinations.ts';

test('ordinary and admin model search land on the permitted exact-model destinations', () => {
  const model = 'vendor/demo+v2&x=1';
  for (const [admin, expected] of [[false, '/pricing'], [true, '/model-manage']] as const) {
    const destination = searchDestination('model', model, admin);
    assert.ok(destination);
    const url = new URL(destination, 'https://panel.invalid');
    assert.equal(url.pathname, expected);
    assert.equal(url.searchParams.get('model'), model);
    assert.deepEqual([...url.searchParams.keys()], ['model']);
  }
});

test('only administrator navigation exposes channel and user targets, using opaque IDs', () => {
  assert.equal(searchDestination('channel', 'supplier_42', true), '/channels?channel_id=supplier_42');
  assert.equal(searchDestination('user', 42, true), '/users?user_id=42');
  assert.equal(searchDestination('channel', 'supplier_42', false), null);
  assert.equal(searchDestination('user', 42, false), null);
  assert.equal(searchDestination('user', 'customer@example.invalid', true), null);
});

test('token links accept only the public UUID field, never a credential', () => {
  const id = 'cfe1c294-a353-4bee-9caf-df2ba7aacd11';
  assert.equal(searchDestination('token', id, false), '/keys?tab=keys&key_id=' + id);
  assert.equal(searchDestination('token', 'sk-example', true), null);
  assert.equal(searchDestination('token', undefined, true), null);
  assert.equal(searchDestination('model', '  ', true), null);
});
