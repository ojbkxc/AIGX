/**
 * UsageLimitEditor 纯逻辑层测试：编辑态 ↔ 接口对象的往返与校验。
 *
 * 覆盖三件事（都是「看起来生效、实际没生效」的高发区）：
 *   1. 单位换算：个 / 万 / 亿 必须精确到整数倍，不能被浮点吃掉；
 *   2. 四项全空 = 不限制（返回 null），而不是「上限 0」；
 *   3. 回显：能整除的大数自动用大单位展示，避免用户数零。
 */
import { describe, it, expect } from 'vitest';
import {
  EMPTY_USAGE_LIMIT_FORM,
  usageLimitFromForm,
  usageLimitToForm,
  type UsageLimitForm,
} from './UsageLimitEditor';

const base = (patch: Partial<UsageLimitForm>): UsageLimitForm => ({
  ...EMPTY_USAGE_LIMIT_FORM,
  ...patch,
});

describe('UsageLimitEditor 纯逻辑', () => {
  it('全空 → 不限制（null）', () => {
    expect(usageLimitFromForm(EMPTY_USAGE_LIMIT_FORM).limit).toBeNull();
  });

  it('单位换算：万 / 亿 精确', () => {
    const r = usageLimitFromForm(base({ metric: 'tokens', daily: '10', dailyUnit: 'wan', total: '1', totalUnit: 'yi' }));
    expect(r.error).toBeUndefined();
    expect(r.limit).toEqual({ metric: 'tokens', daily: 100_000, weekly: null, monthly: null, total: 100_000_000 });
  });

  it('请求次数维度同样支持单位', () => {
    const r = usageLimitFromForm(base({ metric: 'requests', monthly: '3', monthlyUnit: 'wan' }));
    expect(r.limit).toEqual({ metric: 'requests', daily: null, weekly: null, monthly: 30_000, total: null });
  });

  it('非法值（0 / 负数 / 小数不足一单位）→ error', () => {
    expect(usageLimitFromForm(base({ daily: '0' })).error).toBeTruthy();
    expect(usageLimitFromForm(base({ daily: '-5' })).error).toBeTruthy();
    expect(usageLimitFromForm(base({ daily: 'abc' })).error).toBeTruthy();
    // 0.5 个「万」= 5000，是合法整数，不该报错
    expect(usageLimitFromForm(base({ daily: '0.5', dailyUnit: 'wan' })).error).toBeUndefined();
  });

  it('回显：能整除时用大单位', () => {
    const form = usageLimitToForm({ metric: 'tokens', daily: 50_000, weekly: null, monthly: 200_000_000, total: 1234 });
    expect(form.daily).toBe('5');
    expect(form.dailyUnit).toBe('wan');
    expect(form.monthly).toBe('2');
    expect(form.monthlyUnit).toBe('yi');
    expect(form.total).toBe('1234');
    expect(form.totalUnit).toBe('one');
  });

  it('往返：form → limit → form 保持数值', () => {
    const limit = { metric: 'requests' as const, daily: 100, weekly: 700, monthly: null, total: 1_000_000 };
    const back = usageLimitFromForm(usageLimitToForm(limit)).limit;
    expect(back).toEqual(limit);
  });
});
