import { describe, expect, it } from 'vitest';
import { genSpeed, fmtSpeed, speedTone } from './Logs';

describe('生成速度（genSpeed，与上游 A2A requests 页同口径）', () => {
  it('无输出 token 或无总用时 → null（无从算速率）', () => {
    expect(genSpeed(1000, 200, 0)).toBeNull();
    expect(genSpeed(1000, 200, undefined)).toBeNull();
    expect(genSpeed(0, 200, 800)).toBeNull();
    expect(genSpeed(undefined, 200, 800)).toBeNull();
  });

  it('无首响 / 首响无效 → 按总用时计', () => {
    // 无首响：输出 500 ÷ 总用时 1000ms → 500 tok/s
    expect(genSpeed(1000, undefined, 500)).toBe(500);
    // 首响 = 0：与无首响同口径，按总用时
    expect(genSpeed(1000, 0, 500)).toBe(500);
  });

  it('首响有效、流式段 ≥ 下限且 ≥ 总用时一半 → 按流式段计', () => {
    // 总 1000ms、首响 200ms → 流式段 800ms（≥500 且 800*2≥1000）
    // 输出 800 ÷ (800/1000) = 1000 tok/s
    expect(genSpeed(1000, 200, 800)).toBe(1000);
  });

  it('流式段 < 下限（500ms）→ 退回总用时，避免虚高速率', () => {
    // 总 1000ms、首响 900ms → 流式段 100ms < 500 → 退回总用时
    // 输出 100 ÷ (1000/1000) = 100 tok/s（而非虚高的 1000）
    expect(genSpeed(1000, 900, 100)).toBe(100);
  });

  it('流式段 < 总用时一半 → 退回总用时', () => {
    // 总 2000ms、首响 1500ms → 流式段 500ms（达下限但 500*2 < 2000）
    // 退回总用时：输出 500 ÷ 2 = 250 tok/s
    expect(genSpeed(2000, 1500, 500)).toBe(250);
  });

  it('首响 ≥ 总用时 → 流式段为 0 → 退回总用时', () => {
    // 首响异常地等于/超过总用时 → 流式段 0 → 按总用时
    expect(genSpeed(1000, 1000, 300)).toBe(300);
    expect(genSpeed(1000, 1500, 300)).toBe(300);
  });
});

describe('速度读数格式（fmtSpeed）', () => {
  it('无值 → 空串', () => {
    expect(fmtSpeed(null)).toBe('');
  });
  it('≥100 取整', () => {
    expect(fmtSpeed(150)).toBe('150');
    expect(fmtSpeed(100)).toBe('100');
  });
  it('<100 保留一位小数', () => {
    expect(fmtSpeed(45.67)).toBe('45.7');
    expect(fmtSpeed(99.99)).toBe('100.0');
  });
});

describe('速度语义色档（speedTone）', () => {
  it('无值 → 不配色', () => {
    expect(speedTone(null)).toBe('');
  });
  it('按阈值分档', () => {
    expect(speedTone(100)).toBe('good');
    expect(speedTone(60)).toBe('good');
    expect(speedTone(40)).toBe('info');
    expect(speedTone(30)).toBe('info');
    expect(speedTone(20)).toBe('warn');
    expect(speedTone(15)).toBe('warn');
    expect(speedTone(5)).toBe('bad');
  });
});
