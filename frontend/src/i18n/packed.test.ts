// @vitest-environment node
import { expect, it } from 'vitest';
import { gzipSync } from 'node:zlib';
import i18next from 'i18next';
import emitted from 'virtual:aigx-zh-resources';
import emittedEnglish from 'virtual:aigx-en-resources';
import zh from './zh.json';
import en from './en.json';
import { packLanguageColumns, packLanguageResources, unpackLanguageColumns, unpackLanguageResources } from './packed';

it('round-trips every Chinese key/value from the actual virtual module', () => {
  const reconstructed = unpackLanguageResources(emitted);
  expect(Object.keys(reconstructed).sort()).toEqual(Object.keys(zh).sort());
  expect(reconstructed).toEqual(zh);
  const gzipBytes = (value: unknown): number => gzipSync(JSON.stringify(value)).byteLength;
  expect(gzipBytes(emitted)).toBeLessThan(gzipBytes(zh) * 0.85);
});

it('keeps dynamic keys, literal punctuation, empty values and interpolation', async () => {
  const unusual = { 'status.Ready': 'status.Ready', '中文 {{user}}': '中文 {{user}}', empty: '' };
  const rebuilt = unpackLanguageResources(packLanguageResources(unusual));
  const i18n = i18next.createInstance();
  await i18n.init({ lng: 'zh', fallbackLng: false, keySeparator: false, nsSeparator: false,
    resources: { zh: { translation: rebuilt } } });
  const dynamicKey = (state: string): string => `status.${state}`;
  expect(i18n.exists(dynamicKey('Ready'))).toBe(true);
  expect(i18n.t(dynamicKey('Ready'))).toBe('status.Ready');
  expect(i18n.t('中文 {{user}}', { user: '测试' })).toBe('中文 测试');
  expect(i18n.t('empty')).toBe('');
});


it('round-trips each English key/value without inflating the compressed payload', () => {
  const reconstructed = unpackLanguageColumns(emittedEnglish);
  expect(Object.keys(reconstructed).sort()).toEqual(Object.keys(en).sort());
  expect(reconstructed).toEqual(en);
  const gzipBytes = (value: unknown): number => gzipSync(JSON.stringify(value)).byteLength;
  expect(gzipBytes(emittedEnglish)).toBeLessThan(gzipBytes(en) * 0.95);
});

it('retains literal and dynamic keys in the column representation', async () => {
  const unusual = Object.fromEntries([
    ['status.Ready', 'Ready'],
    ['中文 {{user}}', 'English {{user}}'],
    ['empty', ''],
    ['same', 'same'],
    ['__proto__', 'literal key'],
  ]);
  const rebuilt = unpackLanguageColumns(packLanguageColumns(unusual));
  expect(Object.getPrototypeOf(rebuilt)).toBeNull();
  expect(rebuilt['__proto__']).toBe('literal key');
  const i18n = i18next.createInstance();
  await i18n.init({ lng: 'en', fallbackLng: false, keySeparator: false, nsSeparator: false,
    resources: { en: { translation: rebuilt } } });
  const dynamicKey = (state: string): string => `status.${state}`;
  expect(i18n.exists(dynamicKey('Ready'))).toBe(true);
  expect(i18n.t(dynamicKey('Ready'))).toBe('Ready');
  expect(i18n.t('中文 {{user}}', { user: 'fixture' })).toBe('English fixture');
  expect(i18n.t('empty')).toBe('');
});
