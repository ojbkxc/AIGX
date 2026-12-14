import { describe, expect, it } from 'vitest';
import { quotaDisplay } from './quotaDisplay';

describe('raw quota display', () => {
  it.each([
    [0, '0', '0'],
    [999, '999', '999'],
    [1_250, '1.25千', '1,250'],
    [9_999, '9.99千', '9,999'],
    [10_000, '1万', '10,000'],
    [125_200, '12.52万', '125,200'],
    [999_999, '99.99万', '999,999'],
    [1_200_001, '1.2百万', '1,200,001'],
    [99_999_999, '99.99百万', '99,999,999'],
    [250_000_000, '2.5亿', '250,000,000'],
  ])('uses the real unit boundary for %s', (value, compact, exact) => {
    expect(quotaDisplay(value)).toEqual({ compact, exact });
  });

  it('uses locale-specific units and preserves the exact signed value', () => {
    expect(quotaDisplay(1_205_400, 'zh-Hant', true)).toEqual({ compact: '+1.2百萬', exact: '+1,205,400' });
    expect(quotaDisplay(-100_000_000, 'zh-TW').compact).toBe('-1億');
    expect(quotaDisplay(125_200, 'en').compact).toBe('125.2K');
    expect(quotaDisplay(-1_250_000, 'en').compact).toBe('-1.25M');
    expect(quotaDisplay(1_200_000_000, 'en').compact).toBe('1.2B');
    expect(quotaDisplay('-9223372036854775808').exact).toBe('-9,223,372,036,854,775,808');
  });

  it('never invents an exact number for invalid or unsafe input', () => {
    for (const value of [null, undefined, '', 'oops', '1.25', Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(quotaDisplay(value)).toEqual({ compact: '—', exact: '—' });
    }
  });
});
