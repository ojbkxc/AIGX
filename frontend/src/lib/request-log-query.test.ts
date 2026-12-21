import assert from 'node:assert/strict';
import { test } from 'vitest';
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

test('whole-day filters include the last 59 seconds, but never the next calendar day', () => {
  const day = '2026-12-31';
  const query = requestLogFiltersQuery({ ...empty, start: day + 'T00:00', end: day + 'T23:59' });
  const midnight = Date.parse('2027-01-01T00:00') / 1000;
  assert.equal(query.start, Date.parse(day + 'T00:00') / 1000);
  assert.equal(query.end, midnight - 1);
  assert.ok(Date.parse(day + 'T23:59:59') / 1000 <= query.end);
  assert.ok(midnight > query.end);
});

test('spring-forward and fall-back boundaries are based on local calendar midnights', () => {
  const previousTZ = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    for (const [day, next, hours] of [
      ['2026-03-08', '2026-03-09', 23],
      ['2026-11-01', '2026-11-02', 25],
    ] as const) {
      const query = requestLogFiltersQuery({ ...empty, start: day + 'T00:00', end: day + 'T23:59' });
      assert.equal(query.end, Date.parse(next + 'T00:00') / 1000 - 1);
      assert.ok(typeof query.end === 'number' && typeof query.start === 'number');
      assert.equal(query.end - query.start + 1, hours * 3600);
    }
  } finally {
    if (previousTZ === undefined) delete process.env.TZ;
    else process.env.TZ = previousTZ;
  }
});
