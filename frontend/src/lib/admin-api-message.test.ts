import { expect, it } from 'vitest';
import { adminApiMessage, adminHttpStatus } from './admin-api-message';

const t = (key: string, values?: Record<string, number>): string => key.replace('{{status}}', String(values?.status ?? ''));
it('does not treat text containing HTTP numbers as a structured status', () => {
  expect(adminHttpStatus(new Error('upstream text 404'))).toBeUndefined();
  expect(adminHttpStatus({ status: 404 })).toBe(404);
  expect(adminHttpStatus({ status: '404' })).toBeUndefined();
});

it('retains actionable detail but hides raw bodies, stack traces and credential-looking messages', () => {
  expect(adminApiMessage(new Error('Model is not enabled'), 'Failed', t)).toBe('Model is not enabled');
  for (const raw of ['<html>fixture</html>', '{"detail":"fixture"}', 'panic\nstack', 'Authorization: Bearer fixture-secret']) {
    expect(adminApiMessage(Object.assign(new Error(raw), { status: 502 }), 'Failed', t)).toBe('操作失败（HTTP 502）。');
  }
  expect(adminApiMessage({ error: 'fixture' }, 'Failed', t)).toBe('Failed');
});
