import { describe, expect, it, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi } from 'vitest';
import i18n from 'i18next';
import ModelPriceTable, { priceRowOf } from './ModelPriceTable';
import { api } from '../../api';
import { i18nReady } from '../../i18n';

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
  await i18nReady;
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

  it('缓存价：配了正数才展示；0 与 null 都视为未配置（显示「—」，与 /pricing 同口径）', () => {
    const withZero = priceRowOf({ id: 'm', price_input: 1, price_cache: 0 }, 1);
    expect(withZero.cache).toBeNull();
    const withValue = priceRowOf({ id: 'm', price_input: 1, price_cache: 0.2 }, 1);
    expect(withValue.cache).toBe('0.2');
    const withNull = priceRowOf({ id: 'm', price_input: 1, price_cache: null }, 1);
    expect(withNull.cache).toBeNull();
  });

  it('免费：显示 0 且标 free，不是「未定价」', () => {
    const p = priceRowOf({ id: 'free-model', price_type: 'free', price_input: 0, price_output: 0 }, 1);
    expect(p.type).toBe('free');
    expect(p.free).toBe(true);
    expect(p.input).toBe('0');
  });

  it('token 型输入/输出全 0 且无缓存价：按 0 计费 → free（不再显示 ¥0）', () => {
    const p = priceRowOf({ id: 'zero-model', price_type: 'token', price_input: 0, price_output: 0 }, 1);
    expect(p.type).toBe('token');
    expect(p.free).toBe(true);
  });

  it('token 型全 0 但有缓存价：不是免费（缓存仍收费）', () => {
    const p = priceRowOf(
      { id: 'cache-paid', price_type: 'token', price_input: 0, price_output: 0, price_cache: 0.2 },
      1,
    );
    expect(p.free).toBe(false);
    expect(p.cache).toBe('0.2');
  });

  it('token 型全 0 但配了正按次价：不是免费（按次套餐仍扣费）', () => {
    const p = priceRowOf(
      { id: 'dual-paid', price_type: 'token', price_input: 0, price_output: 0, count_price: 0.5 },
      1,
    );
    expect(p.free).toBe(false);
  });

  it('token 型全 0 且按次价为 0 / 未配：仍是免费', () => {
    const zero = priceRowOf(
      { id: 'dual-free', price_type: 'token', price_input: 0, price_output: 0, count_price: 0 },
      1,
    );
    expect(zero.free).toBe(true);
    const missing = priceRowOf(
      { id: 'dual-free-2', price_type: 'token', price_input: 0, price_output: 0 },
      1,
    );
    expect(missing.free).toBe(true);
  });

  it('按次：count 套餐看 count_price，按量套餐看 price_input（双计价口径）', () => {
    const countPlan = priceRowOf(
      { id: 'sdxl', price_type: 'count', price_input: 0.5, count_price: 0.04 },
      7.2,
      'count',
    );
    expect(countPlan.type).toBe('count');
    expect(countPlan.perCall).toBe('0.04');
    expect(countPlan.perCallEffective).toBe('0.04');
    // 按次没有 token 单价：空串（表格据此改走 colSpan 单元格）
    expect(countPlan.input).toBe('');
    expect(countPlan.output).toBe('');

    // 按量套餐：数据面对 count 型恒按 price_input/次 扣
    const tokenPlan = priceRowOf(
      { id: 'sdxl', price_type: 'count', price_input: 0.5, count_price: 0.04 },
      7.2,
    );
    expect(tokenPlan.perCallVolume).toBe('0.5');
    expect(tokenPlan.perCallEffective).toBe('0.5');

    // 未配 count_price → count 套餐下按固定额度（null），绝不回退 input_price
    const missing = priceRowOf({ id: 'sdxl', price_type: 'count', price_input: 0.5 }, 1, 'count');
    expect(missing.perCall).toBeNull();
    expect(missing.perCallEffective).toBeNull();
    // 但按量套餐下仍按 input_price/次
    expect(missing.perCallVolume).toBe('0.5');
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
        { id: 'sdxl', owned_by: 'flux', price_input: 0.5, count_price: 0.04, price_type: 'count' },
        { id: 'flat-only', owned_by: 'flux', price_input: 0.5, price_type: 'count' },
        { id: 'freebie', owned_by: 'local', price_input: 0, price_output: 0, price_type: 'free' },
        { id: 'zero-token', owned_by: 'local', price_input: 0, price_output: 0, price_type: 'token' },
      ],
      price_unit: 'cny_per_million',
      fx_usd_cny: 7.2,
      user_billing_mode: 'count',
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
    // 按次套餐：取 count_price（0.04），不把按量每次价 0.5 当按次价
    expect(container.textContent).toContain('¥0.04');
    // count 型未配 count_price → 「按固定额度」，不显示 ¥0
    expect(container.textContent).toContain('按固定额度');
    // token 全 0（含 price_type=token 的零价行）按 0 计费 → 「免费」，不是 ¥0
    const rowOf = (id: string): HTMLElement => {
      const el = [...container.querySelectorAll('tbody tr')].find((tr) =>
        (tr.textContent ?? '').includes(id),
      );
      expect(el).toBeTruthy();
      return el as HTMLElement;
    };
    expect(rowOf('zero-token').textContent).toContain('免费');
    expect(rowOf('zero-token').textContent).not.toContain('¥0');
    expect(rowOf('sdxl').textContent).toContain('¥0.04');
    expect(rowOf('sdxl').textContent).not.toContain('¥0.5');
    // 未定价模型不在此表的口径说明必须在（否则用户会以为表是「全量模型」）
    expect(container.textContent).toContain('未定价');
  });

  it('按量套餐：count 型展示 price_input/次（用户真实扣费口径），不展示 count_price', async () => {
    vi.spyOn(api, 'listModels').mockResolvedValue({
      success: true,
      data: [
        { id: 'sdxl', owned_by: 'flux', price_input: 0.5, count_price: 0.04, price_type: 'count' },
        { id: 'flat-only', owned_by: 'flux', price_input: 0.5, price_type: 'count' },
      ],
      user_billing_mode: 'token',
    } as never);

    const { container } = renderWith();
    await waitFor(() => expect(container.textContent).toContain('sdxl'));
    const rowOf = (id: string): HTMLElement =>
      [...container.querySelectorAll('tbody tr')].find((tr) =>
        (tr.textContent ?? '').includes(id),
      ) as HTMLElement;
    // token 用户对 count 型按 input_price/次 扣（0.5），count_price 不适用
    expect(rowOf('sdxl').textContent).toContain('¥0.5');
    expect(rowOf('sdxl').textContent).toContain('按量套餐');
    expect(rowOf('sdxl').textContent).not.toContain('¥0.04');
    // 未配 count_price 对 token 用户同样按 input_price/次
    expect(rowOf('flat-only').textContent).toContain('¥0.5');
  });

  it('缓存价 0 视为未配置：渲染「—」而不是 ¥0（与 /pricing 一致）', async () => {
    vi.spyOn(api, 'listModels').mockResolvedValue({
      success: true,
      data: [{ id: 'zero-cache', price_input: 2, price_output: 4, price_cache: 0, price_type: 'token' }],
      fx_usd_cny: 1,
    } as never);

    const { container } = renderWith();
    await waitFor(() => expect(container.textContent).toContain('zero-cache'));
    const cells = [...container.querySelectorAll('tbody tr td')].map((td) => td.textContent ?? '');
    // 缓存列是第 5 列（模型 | 供应商 | 输入价 | 输出价 | 缓存读价）
    expect(cells[4]).toBe('—');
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

  it('长模型名/供应商名：全名进 title，列宽固定不挤后续列；合并列有卡片化 data-col', async () => {
    const longId = 'sn-sensenova-6-8-flash-lite-very-long-name';
    const longOwner = 'deepseek-ai-platform-very-long-org-name';
    vi.spyOn(api, 'listModels').mockResolvedValue({
      success: true,
      data: [
        { id: longId, owned_by: longOwner, price_input: 1, price_output: 2, price_type: 'token' },
        { id: 'sdxl', owned_by: 'flux', price_input: 0.5, price_type: 'count' },
      ],
    } as never);

    const { container } = renderWith();
    await waitFor(() => expect(container.textContent).toContain(longId));

    // 桌面窄容器用横向滚动兜底；≤767px 必须走全局 .table-wrapper 卡片化（不能漏包）
    const table = container.querySelector('table');
    expect(table?.parentElement?.classList.contains('table-wrapper')).toBe(true);

    // 关键列都在（表头）
    const headers = [...container.querySelectorAll('thead th')].map((th) => th.textContent);
    expect(headers).toEqual(['模型', '供应商', '输入价', '输出价', '缓存读价', '计价方式']);

    // 长名单元格：全名 title + 文本仍是全名（截断只发生在视觉层）
    const rows = [...container.querySelectorAll('tbody tr')] as HTMLElement[];
    const tokenRow = rows.find((tr) => (tr.textContent ?? '').includes(longId)) as HTMLElement;
    const modelTd = tokenRow.querySelector('td[data-col="模型"]') as HTMLElement;
    const supplierTd = tokenRow.querySelector('td[data-col="供应商"]') as HTMLElement;
    expect(modelTd.getAttribute('title')).toBe(longId);
    expect(modelTd.textContent).toBe(longId);
    expect(supplierTd.getAttribute('title')).toBe(longOwner);
    expect(supplierTd.textContent).toBe(longOwner);

    // 卡片化标签按列对齐：token 行 6 格各就各位
    const tokenLabels = [...tokenRow.querySelectorAll('td')].map((td) => td.getAttribute('data-col'));
    expect(tokenLabels).toEqual(['模型', '供应商', '输入价', '输出价', '缓存读价', '计价方式']);

    // 按次行有 colSpan 合并列：后续缓存/计价列不能被 hook 按序号错标
    const countRow = rows.find((tr) => (tr.textContent ?? '').includes('sdxl')) as HTMLElement;
    const countLabels = [...countRow.querySelectorAll('td')].map((td) => td.getAttribute('data-col'));
    expect(countLabels).toEqual(['模型', '供应商', '输入价 / 输出价', '缓存读价', '计价方式']);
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