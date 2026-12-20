import { describe, expect, it } from 'vitest';
import zh from '../../../i18n/zh.json';
import en from '../../../i18n/en.json';
import hant from '../../../i18n/zh-Hant.json';
import { UPDATE_STATUS_TEXT } from './types';

function hasText(dict: Record<string, unknown>, key: string): boolean {
  const value = dict[key];
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * 防回归：types.ts 的 UPDATE_STATUS_TEXT 是「运行时动态 key」，i18n-fill-missing
 * 只扫描 .tsx 的 t('字面量') 看不到它们。这里直接校验每个状态文案在 zh/en/zh-Hant
 * 都有非空翻译，避免英文/繁体界面回落成简体中文。
 */
describe('workspace dynamic i18n keys', () => {
  it('translates every UPDATE_STATUS_TEXT value in zh, en and zh-Hant', () => {
    const zhDict = zh as Record<string, unknown>;
    const enDict = en as Record<string, unknown>;
    const hantDict = hant as Record<string, unknown>;
    const values = Object.values(UPDATE_STATUS_TEXT);

    expect(values.length).toBeGreaterThan(0);
    for (const value of values) {
      expect(hasText(zhDict, value), `zh missing: ${value}`).toBe(true);
      expect(hasText(enDict, value), `en missing: ${value}`).toBe(true);
      expect(hasText(hantDict, value), `zh-Hant missing: ${value}`).toBe(true);
      // 英文包不得以中文原文作回退占位。
      expect(enDict[value], `en fallback: ${value}`).not.toBe(value);
    }
  });
});
