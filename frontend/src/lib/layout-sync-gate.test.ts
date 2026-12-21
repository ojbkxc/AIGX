import assert from 'node:assert/strict';
import { test } from 'vitest';
import { classifyLayoutRead, createLayoutSyncGate } from './layout-sync-gate.ts';

test('reset, unset, and failed reads are distinct, including legacy envelopes', () => {
  assert.deepEqual(classifyLayoutRead({ success: true, initialized: true, layout: null }), { kind: 'default' });
  assert.deepEqual(classifyLayoutRead({ success: true, initialized: false, layout: null }), { kind: 'ignore' });
  assert.deepEqual(classifyLayoutRead({ layout: null }), { kind: 'ignore' });
  assert.deepEqual(classifyLayoutRead({ success: false, initialized: true, layout: null }), { kind: 'ignore' });
  assert.deepEqual(classifyLayoutRead({ data: { layout: { hidden: ['/chat'] } } }), {
    kind: 'layout', value: { hidden: ['/chat'] },
  });
  assert.deepEqual(classifyLayoutRead({ data: [] }), { kind: 'ignore' });
});

test('slow reads cannot roll back a save or newer read', async () => {
  const gate = createLayoutSyncGate();
  const older = gate.readToken();
  const newer = gate.readToken();
  assert.ok(older && newer);
  assert.equal(gate.current(older), false);
  assert.equal(gate.current(newer), true);
  const writing = gate.write(async () => {});
  assert.equal(gate.readToken(), null);
  await writing;
  assert.equal(gate.current(newer), false);
  const final = gate.readToken();
  assert.ok(final && gate.current(final));
});

test('multiple preference saves finish in action order and a failed save does not poison the queue', async () => {
  const gate = createLayoutSyncGate();
  const calls: string[] = [];
  let advance!: () => void;
  const blocked = new Promise<void>(resolve => { advance = resolve; });
  const first = gate.write(async () => {
    calls.push('first');
    await blocked;
    throw new Error('test failure');
  });
  const failure = assert.rejects(first, /test failure/);
  const second = gate.write(async () => { calls.push('second'); return 2; });
  await Promise.resolve();
  assert.deepEqual(calls, ['first']);
  assert.equal(gate.readToken(), null);
  advance();
  await failure;
  assert.equal(await second, 2);
  assert.deepEqual(calls, ['first', 'second']);
  assert.ok(gate.readToken());
});
