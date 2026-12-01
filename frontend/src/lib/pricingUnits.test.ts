import { describe, expect, it } from 'vitest';
import {
  PER_MILLION_SCALE,
  discountRatio,
  formatDiscount,
  formatPerMillion,
  formatPriceNumber,
  fromPerMillion,
  parsePerMillionInput,
  toPerMillion,
} from './pricingUnits';

/**
 * 定价单位换算的单测 —— 2026-12 重标定后：存储即「CNY / 百万 token」，换算**恒等**。
 *
 * 历史背景：曾为「存储 = 每 1K」，界面每百万 = 存储 × 1000。后端已改为每百万存储，
 * 故 `toPerMillion` / `fromPerMillion` 退化为恒等（仅规整浮点尾巴）。这些用例把
 * 「恒等」钉死，防止有人误把 ×1000 加回来（会把价格放大 1000 倍）。
 */
describe('toPerMillion（存储值 → 界面每百万，恒等）', () => {
  it('换算系数常量保留（供旧引用），但不再参与换算', () => {
    expect(PER_MILLION_SCALE).toBe(1000);
  });

  it('恒等：0.3 → 0.3', () => {
    expect(toPerMillion(0.3)).toBe(0.3);
  });

  it('恒等：0.6 → 0.6', () => {
    expect(toPerMillion(0.6)).toBe(0.6);
  });

  it('恒等：0.0025 → 0.0025', () => {
    expect(toPerMillion(0.0025)).toBe(0.0025);
  });

  it('恒等：0.01 → 0.01（绝不放大成 10）', () => {
    expect(toPerMillion(0.01)).toBe(0.01);
  });

  it('恒等：1 → 1（绝不放大成 1000）', () => {
    expect(toPerMillion(1)).toBe(1);
  });

  it('非有限值原样透传（不做静默归零）', () => {
    expect(toPerMillion(NaN)).toBeNaN();
    expect(toPerMillion(Infinity)).toBe(Infinity);
  });
});

describe('fromPerMillion（界面每百万 → 存储值，恒等）', () => {
  it('恒等：0.3 → 0.3', () => {
    expect(fromPerMillion(0.3)).toBe(0.3);
  });

  it('恒等：0.0025 → 0.0025', () => {
    expect(fromPerMillion(0.0025)).toBe(0.0025);
  });

  it('恒等：10 → 10（绝不缩小成 0.01）', () => {
    expect(fromPerMillion(10)).toBe(10);
  });

  it('往返恒等：任意存储值 to→from 不变', () => {
    const storages = [0.3, 0.6, 0.0025, 0.01, 0.5, 0, 1234.5];
    for (const storage of storages) {
      const ui = toPerMillion(storage);
      expect(fromPerMillion(ui)).toBe(storage);
    }
  });

  it('非有限值原样透传', () => {
    expect(fromPerMillion(NaN)).toBeNaN();
  });
});

describe('formatPriceNumber（展示串去浮点尾巴）', () => {
  it('1000 保留为 1000，不会被裁成 1', () => {
    expect(formatPriceNumber(1000)).toBe('1000');
  });

  it('只在有小数位时裁零：1.50 → 1.5、2 → 2', () => {
    expect(formatPriceNumber(1.5)).toBe('1.5');
    expect(formatPriceNumber(2)).toBe('2');
    expect(formatPriceNumber(12.25)).toBe('12.25');
  });

  it('0.30000000000000004 → 0.3，0.0025000000000000005 → 0.0025', () => {
    expect(formatPriceNumber(0.30000000000000004)).toBe('0.3');
    expect(formatPriceNumber(0.0025000000000000005)).toBe('0.0025');
  });

  it('0 → 0，负数按数值展示', () => {
    expect(formatPriceNumber(0)).toBe('0');
    expect(formatPriceNumber(-1.5)).toBe('-1.5');
  });

  it('空值与非有限值 → 占位符', () => {
    expect(formatPriceNumber(null)).toBe('—');
    expect(formatPriceNumber(undefined)).toBe('—');
    expect(formatPriceNumber(NaN)).toBe('—');
  });
});

describe('formatPerMillion（存储值 → 每百万展示串，恒等）', () => {
  it('0.3 → "0.3"', () => {
    expect(formatPerMillion(0.3)).toBe('0.3');
  });

  it('0.0025 → "0.0025"（无浮点尾巴）', () => {
    expect(formatPerMillion(0.0025)).toBe('0.0025');
  });

  it('未定价（undefined）→ "—"，不显示成 0 元', () => {
    expect(formatPerMillion(undefined)).toBe('—');
  });
});

describe('parsePerMillionInput（界面输入串 → 存储值，恒等）', () => {
  it('空串按 0（沿用既有编辑器留空即 0 的口径）', () => {
    expect(parsePerMillionInput('')).toBe(0);
  });

  it('"0.3" → 0.3（不再 ÷1000）', () => {
    expect(parsePerMillionInput('0.3')).toBe(0.3);
  });

  it('"0.0025" → 0.0025', () => {
    expect(parsePerMillionInput('0.0025')).toBe(0.0025);
  });

  it('"10" → 10（不再缩成 0.01）', () => {
    expect(parsePerMillionInput('10')).toBe(10);
  });

  it('非数字输入 → NaN（让上层拦下来，不静默存 0）', () => {
    expect(parsePerMillionInput('abc')).toBeNaN();
  });
});

describe('discountRatio（我们价 / 官方价）', () => {
  it('0.3 对 3.0 → 0.1（1 折）', () => {
    expect(discountRatio(0.3, 3.0)).toBeCloseTo(0.1, 10);
  });

  it('0.15 对 3.0 → 0.05（0.5 折）', () => {
    expect(discountRatio(0.15, 3.0)).toBeCloseTo(0.05, 10);
  });

  it('官方价缺失 → null（界面显示未登记，不凭空算折扣）', () => {
    expect(discountRatio(0.3, null)).toBeNull();
    expect(discountRatio(0.3, undefined)).toBeNull();
  });

  it('官方价为 0 或负数 → null', () => {
    expect(discountRatio(0.3, 0)).toBeNull();
    expect(discountRatio(0.3, -1)).toBeNull();
  });

  it('我们价缺失 → null', () => {
    expect(discountRatio(null, 3.0)).toBeNull();
  });

  it('我们价高于官方价 → 比率 ≥ 1，由调用方按「无折扣」处理', () => {
    expect(discountRatio(3.0, 3.0)).toBeCloseTo(1, 10);
    expect(discountRatio(6.0, 3.0)).toBeCloseTo(2, 10);
  });
});

describe('formatDiscount（比率 → 中文「折」）', () => {
  it('0.1 → 1 折', () => {
    expect(formatDiscount(0.1)).toBe('1 折');
  });

  it('0.25 → 2.5 折', () => {
    expect(formatDiscount(0.25)).toBe('2.5 折');
  });

  it('0.05 → 0.5 折', () => {
    expect(formatDiscount(0.05)).toBe('0.5 折');
  });

  it('0.5 → 5 折（不显示成 5.0 折）', () => {
    expect(formatDiscount(0.5)).toBe('5 折');
  });

  it('1 → 10 折（比率 ≥ 1 时由界面改用「无折扣」文案）', () => {
    expect(formatDiscount(1)).toBe('10 折');
  });
});
