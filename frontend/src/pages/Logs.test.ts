import { describe, expect, it } from 'vitest';
import { genSpeed, fmtSpeed, speedTone, LOG_PAGE_SIZES, resolveLogFilters } from './Logs';
import { requestLogFiltersQuery } from '../lib/request-log-query';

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

describe('请求日志筛选契约', () => {
  it('页面条数档位不超过后端单页硬上限 100', () => {
    expect(LOG_PAGE_SIZES).toEqual([20, 50, 100]);
    expect(Math.max(...LOG_PAGE_SIZES)).toBeLessThanOrEqual(100);
  });

  it('恢复预设时间档时按今天重算起止，不复用落盘的旧日期', () => {
    const saved = {
      user: '', model: '', channel: '', key: '', ownedKey: '', status: '', keyword: '', client: '',
      start: '2020-01-01T00:00', end: '2020-01-02T23:59', range: '7',
    };
    const restored = resolveLogFilters(new URLSearchParams(), true, saved);
    expect(restored.range).toBe('7');
    expect(restored.start).not.toBe(saved.start);
    expect(restored.end).not.toBe(saved.end);
    expect(restored.start).toMatch(/^\d{4}-\d{2}-\d{2}T00:00$/);
    expect(restored.end).toMatch(/^\d{4}-\d{2}-\d{2}T23:59$/);
  });

  it('自定义时间档与链接起止原样保留', () => {
    const saved = {
      user: '', model: '', channel: '', key: '', ownedKey: '', status: '', keyword: '', client: '',
      start: '2026-12-01T09:00', end: '2026-12-02T10:30', range: 'custom',
    };
    expect(resolveLogFilters(new URLSearchParams(), true, saved)).toMatchObject({
      range: 'custom', start: '2026-12-01T09:00', end: '2026-12-02T10:30',
    });
    const linked = resolveLogFilters(new URLSearchParams('start=2026-12-12&end=2026-12-13'), true, saved);
    expect(linked).toMatchObject({
      range: 'custom', start: '2026-12-12T00:00', end: '2026-12-13T23:59',
    });
    const cleared = resolveLogFilters(new URLSearchParams(), true, {
      ...saved, range: 'all', start: '2020-01-01T00:00', end: '2020-01-02T23:59',
    });
    expect(cleared).toMatchObject({ range: 'all', start: '', end: '' });
  });

  it('真实填入的筛选值全部以 RequestLogQuery 约定的参数名发出', () => {
    const filters = {
      user: 'person@example.com', model: 'gpt-4o', channel: 'ch-1', status: 'error',
      keyword: ' timeout ', client: ' cursor ', key: 'TaIl',
      start: '2026-12-01T09:00', end: '2026-12-02T10:30',
    };
    expect(requestLogFiltersQuery(filters, true)).toEqual({
      user: 'person@example.com', model: 'gpt-4o', channel: 'ch-1', status: 'error',
      keyword: 'timeout', client: 'cursor', key_suffix: 'TaIl',
      start: Math.floor(new Date('2026-12-01T09:00').getTime() / 1000),
      end: Math.floor(new Date('2026-12-02T10:30').getTime() / 1000),
    });
    expect(requestLogFiltersQuery({
      ...filters, user: '', model: '', channel: '', status: '', keyword: ' ', client: '', key: '', start: '', end: '',
    }, true)).toEqual({});
  });
});
