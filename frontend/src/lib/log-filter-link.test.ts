import assert from 'node:assert/strict';
import { test } from 'vitest';
import { readLogLinkFilters, writeLogLink } from './log-filter-link.ts';

test('applied request link never writes a user, key, identifier, or text query', () => {
  const filters = {
    user: 'nobody@example.com', key: 'sk-private', client: 'client', model: 'model',
    channel: 'id', keyword: 'private error', status: 'error', range: '7', start: '', end: '',
  } as const;
  const link = writeLogLink(filters, { tab: 'requests', view: 'timeline', page: 2 });
  assert.deepEqual(Object.fromEntries(link), {
    view: 'timeline', status: 'error', range: '7', page: '2',
  });
  const audit = writeLogLink({
    status: 'error', range: '7', start: '', end: '',
  }, { tab: 'audits', view: 'timeline', page: 2 });
  assert.deepEqual(Object.fromEntries(audit), { tab: 'audits', page: '2' });
});

test('custom date/time windows keep their applied bounds and accept legacy calendar-day drill-downs', () => {
  const filters = { status: 'ok', range: 'custom', start: '2026-12-12T11:15', end: '2026-12-13T12:30' };
  const url = writeLogLink(filters, { tab: 'requests', view: 'table', page: 1 });
  assert.equal(url.get('start'), new Date(filters.start).toISOString());
  assert.equal(url.get('end'), new Date(filters.end).toISOString());
  assert.deepEqual(readLogLinkFilters(url), filters);
  assert.deepEqual(readLogLinkFilters(new URLSearchParams('start=2026-12-12&end=2026-12-13&range=7')), {
    status: undefined, range: 'custom', start: '2026-12-12T00:00', end: '2026-12-13T23:59',
  });
});

test('malformed and free-text values never become active time or status filters', () => {
  assert.deepEqual(readLogLinkFilters(new URLSearchParams('start=2026-02-30&end=not-a-date&range=unknown&status=no')), {
    status: undefined, range: undefined, start: '', end: '',
  });
  const invalid = writeLogLink({ status: '@', range: 'custom', start: 'secret', end: 'wrong' }, {
    tab: 'requests', view: 'unused', page: Number.MAX_SAFE_INTEGER + 1,
  });
  assert.equal(invalid.toString(), 'range=custom');
});
