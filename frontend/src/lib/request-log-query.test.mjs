import assert from 'node:assert/strict';
import test from 'node:test';
import { requestLogFiltersQuery } from './request-log-query.ts';

const empty = { user: '', model: '', channel: '', status: '', start: '', end: '', keyword: '', client: '' };

test('request log query retains applied filters and sends the Key suffix for administrators only', () => {
  const filters = {
    user: 'admin@example.test', model: 'demo', channel: 'provider', status: 'error',
    start: '2026-12-01T09:00', end: '2026-12-02T10:30', keyword: ' failed ', client: ' cursor ', key: 'tail',
  };
  assert.deepEqual(requestLogFiltersQuery(filters), {
    user: filters.user, model: filters.model, channel: filters.channel, status: 'error',
    start: Date.parse(filters.start) / 1000, end: Date.parse(filters.end) / 1000,
    keyword: 'failed', client: 'cursor',
  });
});

test('blank or unusable filter values do not reach the request', () => {
  assert.deepEqual(requestLogFiltersQuery({ ...empty, start: 'not-a-date', keyword: ' ', client: '\t' }), {});
});

test('the Key suffix is scoped to administrators and blank input is omitted', () => {
  assert.deepEqual(requestLogFiltersQuery({ ...empty, key: ' sUf ' }, true), { key_suffix: 'sUf' });
  assert.deepEqual(requestLogFiltersQuery({ ...empty, key: ' sUf ' }, false), {});
  assert.deepEqual(requestLogFiltersQuery({ ...empty, key: '  ' }, true), {});
});
