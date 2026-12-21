import assert from 'node:assert/strict';
import { test } from 'vitest';
import { mapReadinessResponse } from './console-readiness.ts';

test('readiness accepts only the documented positive response', () => {
  assert.equal(mapReadinessResponse(200, 'text/plain; charset=utf-8', 'ok\n'), 'ready');
  assert.equal(mapReadinessResponse(200, 'text/html', '<p>ok</p>'), 'unavailable');
  assert.equal(mapReadinessResponse(200, 'text/plain', 'unexpected'), 'unavailable');
});

test('gateway reporting not ready is distinct from an unreadable probe', () => {
  assert.equal(mapReadinessResponse(503, 'text/plain', 'readyz check failed\n'), 'not-ready');
  assert.equal(mapReadinessResponse(503, 'text/html', 'proxy unavailable'), 'unavailable');
  assert.equal(mapReadinessResponse(401, null, ''), 'unavailable');
});
