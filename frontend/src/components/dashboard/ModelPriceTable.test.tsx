import { describe, expect, it, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi } from 'vitest';
import i18n from 'i18next';
import ModelPriceTable, { priceRowOf } from './ModelPriceTable';
import { api } from '../../api';
import '../../i18n';

/**
 * 用户价格表（业主原话「登陆后没看每个模型的价格」）。
 *
 * 2026-12 重标定后后端 `price_*` 已是 CNY / 百万 token（count = CNY/次），前端直接
 * 展示原值（不 ×1000、不 ×汇率），币种恒为 ¥。三条判据：
 * 1. 单位：直接展示原值（防止有人把 ×1000/×fx 加回来）。
 * 2. 三态计价方式不可混：免费 ≠ 未定价 ≠ 按次。
 * 3. 币种恒 ¥（价格本就是人民币）。
 */

beforeEach(async () => {
  localStorage.setItem('i18n_lang', 'zh');
  await i18n.changeLanguage('zh');
});

function renderWith(): { container: HTMLElement } {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ModelPriceTable />
    </QueryClientProvider>,
  );
}

describe('priceRowOf — 单位与三态计价（纯函数）', () => {
  it('按 token：CNY/百万 直接展示（不 ×1000、不 ×汇率）', () => {
    // 2.5 CNY/百万、10 CNY/百万 —— 原值直出
    const p = priceRowOf({ id: 'glm-4', price_input: 2.5, price_output: 10 }, 7.2);
    expect(p.type).toBe('token');
    expect(p.currency).toBe('¥');
    expect(p.input).toBe('2.5');
    expect(p.output).toBe('10');
    // 缓存价未配置 → null（不是 0，0 表示「缓存读免费」）
    expect(p.cache).toBeNull();
  });

  it('缓存价配了就原值展示，配成 0 则显示 0（与 null 区分）', () => {
    const withZero = priceRowOf({ id: 'm', price_input: 1, price_cache: 0 }, 1);
    expect(withZero.cache).toBe('0');
    const withValue = priceRowOf({ id: 'm', price_input: 1, price_cache: 0.2 }, 1);
    expect(withValue.cache).toBe('0.2');
  });

  it('免费：显示 0 且标 free，不是「未定价」', () => {
    const p = priceRowOf({ id: 'free-model', price_type: 'free', price_input: 0, price_output: 0 }, 1);
    expect(p.type).toBe('free');
    expect(p.free).toBe(true);
    expect(p.input).toBe('0');
  });

  it('按次：input_price 是每次价格（CNY/次），原值直出，不给输入/输出两列', () => {
    const p = priceRowOf({ id: 'sdxl', price_type: 'count', price_input: 0.04 }, 7.2);
    expect(p.type).toBe('count');
    expect(p.perCall).toBe('0.04');
    // 按次没有 token 单价：空串（表格据此改走 colSpan 单元格）
    expect(p.input).toBe('');
    expect(p.output).toBe('');
  });

  it('未知 price_type 按 token 处理（与后端 default_price_type 一致），不误判成免费', () => {
    const p = priceRowOf({ id: 'm', price_type: 'weird', price_input: 1 }, 1);
    expect(p.type).toBe('token');
    expect(p.free).toBe(false);
    expect(p.input).toBe('1');
  });

  it('币种恒为 ¥（价格本就是人民币，与 fx 参数无关）', () => {
    for (const fx of [0, Number.NaN, -3, 7.2]) {
      const p = priceRowOf({ id: 'm', price_input: 2.5 }, fx);
      expect(p.currency).toBe('¥');
      expect(p.input).toBe('2.5');
    }
  });
});

describe('ModelPriceTable — 渲染与取数', () => {
  it('渲染清单、单位说明与「未定价不显示」的口径说明', async () => {
    vi.spyOn(api, 'listModels').mockResolvedValue({
      success: true,
      data: [
        { id: 'glm-4.7-flash', owned_by: 'zhipu', price_input: 2.5, price_output: 10, price_type: 'token' },
        { id: 'sdxl', owned_by: 'flux', price_input: 0.04, price_type: 'count' },
        { id: 'freebie', owned_by: 'local', price_input: 0, price_output: 0, price_type: 'free' },
      ],
      price_unit: 'cny_per_million',
      fx_usd_cny: 7.2,
    } as never);

    const { container } = renderWith();
    await waitFor(() => expect(container.textContent).toContain('glm-4.7-flash'));

    // 三态各出现一次，且各自形态正确
    expect(container.textContent).toContain('按 Token');
    expect(container.textContent).toContain('按次');
    expect(container.textContent).toContain('免费');
    // 币种恒 ¥（价格本就是人民币）
    expect(container.textContent).toContain('¥');
    // 直接展示原值（不 ×1000）
    expect(container.textContent).toContain('¥2.5');
    // 未定价模型不在此表的口径说明必须在（否则用户会以为表是「全量模型」）
    expect(container.textContent).toContain('未定价');
  });

  it('搜索按模型名过滤，不改变排序分组', async () => {
    vi.spyOn(api, 'listModels').mockResolvedValue({
      success: true,
      data: [
        { id: 'bbb-model', owned_by: 'z-p', price_input: 0.001 },
        { id: 'aaa-model', owned_by: 'a-p', price_input: 0.001 },
      ],
      fx_usd_cny: 1,
    } as never);

    const { container } = renderWith();
    await waitFor(() => expect(container.textContent).toContain('bbb-model'));
    // 默认按供应商排序：a-p 的 aaa-model 在前
    const nameCells = (): string[] =>
      [...container.querySelectorAll('tbody tr td:first-child')].map((td) => td.textContent ?? '');
    expect(nameCells()).toEqual(['aaa-model', 'bbb-model']);

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'bbb' } });
    expect(nameCells()).toEqual(['bbb-model']);
  });

  it('清单为空时给「暂无可用」而不是空白表格', async () => {
    vi.spyOn(api, 'listModels').mockResolvedValue({ success: true, data: [], fx_usd_cny: 1 } as never);
    const { container } = renderWith();
    await waitFor(() => expect(container.textContent).toContain('暂无可用模型'));
    expect(container.querySelector('tbody')).toBeNull();
  });

  it('老后端不带 price_unit/fx_usd_cny 时不崩、仍按原值 ¥ 展示', async () => {
    vi.spyOn(api, 'listModels').mockResolvedValue({
      success: true,
      data: [{ id: 'm', price_input: 0.3 }],
    } as never);
    const { container } = renderWith();
    await waitFor(() => expect(container.textContent).toContain('m'));
    expect(container.textContent).toContain('¥0.3');
  });
});