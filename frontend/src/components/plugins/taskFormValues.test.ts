import { expect, it } from 'vitest';
import type { TaskPluginField } from '../../api/taskPlugins';
import {
  applyFormPatch,
  draftValuesFromJob,
  fieldDefaultValues,
  isFieldVisible,
  missingRequiredFields,
  safeImageDataUrl,
  submittedClearSecrets,
  submittedValues,
} from './taskFormValues';

const field = (overrides: Partial<TaskPluginField> & { key: string; type: string }): TaskPluginField => ({
  label: overrides.key,
  placeholder: '',
  description: '',
  required: false,
  secret: false,
  group: 'basic',
  defaultValue: null,
  min: null,
  max: null,
  unit: '',
  options: [],
  when: null,
  ...overrides,
});

const fields: TaskPluginField[] = [
  field({ key: 'account', type: 'text', required: true }),
  field({ key: 'token', type: 'password', secret: true, required: true }),
  field({ key: 'retries', type: 'number', defaultValue: 2 }),
  field({ key: 'notify', type: 'switch' }),
  field({ key: 'tags', type: 'multiselect', options: [{ value: 'a', label: 'A' }] }),
  field({ key: 'mode', type: 'segmented', options: [{ value: 'daily', label: '每日' }, { value: 'hourly', label: '每小时' }] }),
  field({ key: 'notifyWhen', type: 'text', required: true, when: { key: 'mode', equals: 'hourly' } }),
];

it('builds defaults without secret values and keeps selects/segmented shapes', () => {
  expect(fieldDefaultValues(fields)).toEqual({
    retries: 2,
    notify: false,
    tags: [],
    mode: 'daily',
  });
  expect(fieldDefaultValues([field({ key: 'key', type: 'text', secret: true, defaultValue: 'leak' })])).toEqual({});
});

it('keeps untouched types and unrendered keys while scrubbing secret plaintext from job values', () => {
  const draft = draftValuesFromJob(fields, {
    account: 'alice',
    retries: 5,
    legacy: { keep: true },
    token: 'stored-plaintext-must-not-enter-form',
  });
  expect(draft).toEqual({
    account: 'alice',
    retries: 5,
    legacy: { keep: true },
    notify: false,
    tags: [],
    mode: 'daily',
  });
  expect('token' in draft).toBe(false);
});

it('submits typed values, omits empty secrets and keeps explicit secret updates', () => {
  expect(submittedValues(fields, {
    account: 'alice', retries: 3, tags: ['a'], legacy: { keep: true }, token: '',
  })).toEqual({ account: 'alice', retries: 3, tags: ['a'], legacy: { keep: true } });
  expect(submittedValues(fields, { account: 'alice', token: 'new-secret' })).toEqual({
    account: 'alice', token: 'new-secret',
  });
  expect(submittedClearSecrets(fields, ['token', 'unknown'])).toEqual(['token']);
});

it('reports only visible required fields with saved secrets counted as present', () => {
  const values = { account: 'alice', mode: 'daily' };
  expect(missingRequiredFields(fields, values, { token: true }).map(item => item.key)).toEqual([]);
  expect(missingRequiredFields(fields, values, {}).map(item => item.key)).toEqual(['token']);
  expect(missingRequiredFields(fields, { ...values, account: '  ' }, { token: true }).map(item => item.key)).toEqual(['account']);
  const hourly = missingRequiredFields(fields, { account: 'alice', mode: 'hourly' }, { token: true });
  expect(hourly.map(item => item.key)).toEqual(['notifyWhen']);
  expect(isFieldVisible(fields[6], { mode: 'daily' }, fields)).toBe(false);
  expect(isFieldVisible(fields[6], { mode: 'hourly' }, fields)).toBe(true);
});

it('applies patchForm without writing secret fields back and accepts only safe image data URLs', () => {
  expect(applyFormPatch(fields, { account: 'alice' }, { account: 'bob', token: 'leak' })).toEqual({ account: 'bob' });
  expect(applyFormPatch(fields, { account: 'alice' }, { token: 'leak' })).toBeUndefined();
  expect(applyFormPatch(fields, { account: 'alice' }, null)).toBeUndefined();
  expect(safeImageDataUrl('data:image/svg+xml;base64,PHN2Zy8+')).toBe('data:image/svg+xml;base64,PHN2Zy8+');
  expect(safeImageDataUrl('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');
  expect(safeImageDataUrl('javascript:alert(1)')).toBeUndefined();
  expect(safeImageDataUrl('https://example.test/qr.png')).toBeUndefined();
  expect(safeImageDataUrl(null)).toBeUndefined();
});
