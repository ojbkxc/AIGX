import { describe, expect, it } from 'vitest';
import { fmtAxis, fmtTokenExact, fmtTokens } from './format';

describe('token usage units', () => {
  it.each([
    [0, '0'], [9_999, '9,999'], [12_500, '1.3万'], [1_000_000, '1百万'],
    [2_500_000, '2.5百万'], [25_000_000, '25百万'], [100_000_000, '1亿'],
    [120_600_000, '1.21亿'], [1_200_000_000_000, '1.2万亿'],
  ])('formats %s in simplified Chinese', (value, expected) => {
    expect(fmtTokens(value, 'zh')).toBe(expected);
  });

  it('localizes compact units but keeps the full count available', () => {
    expect(fmtTokens(2_500_001, 'zh-Hant')).toBe('2.5百萬');
    expect(fmtTokens(120_000_000, 'zh-TW')).toBe('1.2億');
    expect(fmtTokens(1_200_000_000, 'en')).toBe('1.2B');
    expect(fmtTokens(2_500_001, 'en')).toBe('2.5M');
    expect(fmtTokenExact(2_500_001, 'zh-Hant')).toBe('2,500,001');
    expect(fmtTokens(null, 'zh')).toBe('—');
    expect(fmtTokens(Infinity, 'zh')).toBe('—');
    expect(fmtTokenExact(undefined, 'en')).toBe('—');
  });

  it('shows an axis with consistent English units and no invented values', () => {
    expect(fmtAxis(500_000_000, 2_000_000_000, 'en')).toBe('0.5B');
    expect(fmtAxis(500_000_000, 2_000_000_000, 'zh')).toBe('5亿');
    expect(fmtAxis(500_000_000, 2_000_000_000, 'zh-Hant')).toBe('5億');
  });
});
