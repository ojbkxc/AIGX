/**
 * 独立验证（badge-verifier，t2）——「编辑态实时折扣徽标 + 免费醒目徽标」。
 *
 * 与实现者 `ModelPricePage.badges.test.tsx` 相互独立：这里刻意补实现者未覆盖的角度：
 *  - 输出价 / 缓存价命中折扣（不是只测输入价）；
 *  - 编辑态「模型倍率 / 本组倍率」实时参与实付价（改倍率折扣立即变）；
 *  - 清空官方价、取消编辑后徽标回退到持久化值；
 *  - 已定价行编辑成全 0 → 免费徽标实时出现（paid → free）；
 *  - 双计价：token 全 0 但有正按次价不算免费；清空按次价才变免费；
 *  - 跨行隔离：编辑 A 不影响 B；
 *  - 免费徽标在「模型名单元格」（.mpg-free-badge pill）而非价格列绿字（.mpg-free）；
 *  - 已下架免费行仍显示免费徽标且与「已下架」标记共存；
 *  - 负值 / 非有限官方价 / 负价不出折扣。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from 'i18next';
import { ToastProvider } from '../components/Toast';
import ModelPricePage, {
  buildEditPreviewRow,
  serializePriceEdit,
  isFreeModel,
  officialDealOf,
  type PriceEditDraft,
} from './ModelPricePage';
import { i18nReady } from '../i18n';
import type { PublicPricingModel } from '../api/endpoints/pricing';

/** 行工厂：默认是已定价、已上架、无官方价、倍率 1 的 token 行。 */
function row(overrides: Partial<PublicPricingModel> = {}): PublicPricingModel {
  return {
    model_name: 'm',
    cache_price: null,
    count_price: null,
    price_type: 'token',
    model_ratio: 1,
    priced: true,
    listed: true,
    capabilities: [],
    context_length: null,
    official_input_price: null,
    official_output_price: null,
    official_cache_price: null,
    ...overrides,
  };
}

function draft(overrides: Partial<PriceEditDraft> = {}): PriceEditDraft {
  return {
    editType: 'token',
    editInput: '',
    editOutput: '',
    editCache: '',
    editCountPrice: '',
    editRatio: '',
    editOfficialInput: '',
    editOfficialOutput: '',
    editOfficialCache: '',
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;

function stubPricing(data: unknown): void {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const target = String(url);
    const method = init?.method ?? 'GET';
    if (target.includes('/api/models/price')) return jsonResponse({ success: true, data: {} });
    if (target.includes('/api/pricing/public')) return jsonResponse({ success: true, data });
    if (target.includes('/api/pricing/') && method === 'DELETE') {
      return jsonResponse({ success: true, data: null });
    }
    if (target.includes('/api/pricing')) return jsonResponse({ success: true, data: [] });
    throw new Error(`unexpected fetch: ${url} ${init?.method ?? ''}`);
  });
}

function meta(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    currencies: { USD: 1, CNY: 7.3 },
    user_group_ratio: 1,
    user_billing_mode: 'token',
    ...overrides,
  };
}

function renderPage(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ModelPricePage />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

function rowOf(model: string): HTMLElement {
  const node = screen.getByText(model).closest('tr');
  expect(node).toBeTruthy();
  return node as HTMLElement;
}

function setAdmin(): void {
  localStorage.setItem('role', 'admin');
}

beforeEach(async () => {
  await i18nReady;
  localStorage.clear();
  sessionStorage.setItem('mpg:view', 'table');
  localStorage.setItem('i18n_lang', 'zh');
  await i18n.changeLanguage('zh');
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// ------------------------- 纯函数：计算口径 -------------------------

describe('纯函数：实付价 = 价格 × 模型倍率 × 本组倍率', () => {
  const base = row({ input_price: 5, output_price: 5 });

  it('本组倍率参与实付：同价 groupRatio=2 时折扣变化（2.5 折 → 5 折）', () => {
    const p = buildEditPreviewRow(base, draft({ editInput: '2.5', editOfficialInput: '10' }));
    expect(officialDealOf(p, 1)?.label).toBe('2.5 折');
    expect(officialDealOf(p, 2)?.label).toBe('5 折');
  });

  it('模型倍率参与实付：editRatio=0.5 使 5/10 变 2.5/10', () => {
    const p = buildEditPreviewRow(
      base,
      draft({ editInput: '5', editOfficialInput: '10', editRatio: '0.5' }),
    );
    expect(officialDealOf(p)?.label).toBe('2.5 折');
  });

  it('输出价命中折扣（输入未登记官方价，仅官方输出价）', () => {
    const p = buildEditPreviewRow(
      base,
      draft({ editInput: '5', editOutput: '5', editOfficialOutput: '10' }),
    );
    expect(officialDealOf(p)?.label).toBe('5 折');
  });

  it('缓存价命中折扣（输入/输出均无官方价，仅官方缓存价）', () => {
    const p = buildEditPreviewRow(
      base,
      draft({ editInput: '5', editOutput: '5', editCache: '5', editOfficialCache: '10' }),
    );
    expect(officialDealOf(p)?.label).toBe('5 折');
  });

  it('输入/输出/缓存任一 0<ratio<1 命中：输入不打折、输出打折仍出徽标', () => {
    const p = buildEditPreviewRow(
      base,
      draft({
        editInput: '10',
        editOutput: '5',
        editOfficialInput: '10',
        editOfficialOutput: '10',
      }),
    );
    expect(officialDealOf(p)?.label).toBe('5 折');
  });
});

describe('纯函数：边界与容错', () => {
  const base = row({ input_price: 5, output_price: 5 });

  it('价格空串按 0（与保存语义一致）', () => {
    const p = buildEditPreviewRow(base, draft({ editInput: '', editOutput: '' }));
    expect(p.input_price).toBe(0);
    expect(p.output_price).toBe(0);
  });

  it('官方价空 / 0 / 负 / 非有限 → 不出折扣', () => {
    for (const official of ['', '0', '-5', 'abc', '1e999']) {
      const p = buildEditPreviewRow(
        base,
        draft({ editInput: '5', editOutput: '5', editOfficialInput: official }),
      );
      expect(officialDealOf(p), `official=${official}`).toBeNull();
    }
  });

  it('售价负 / 非有限按 0 → 无折扣（不抛错）', () => {
    for (const input of ['-3', 'abc', 'Infinity']) {
      const p = buildEditPreviewRow(
        base,
        draft({ editInput: input, editOutput: '5', editOfficialInput: '10' }),
      );
      expect(officialDealOf(p), `input=${input}`).toBeNull();
    }
  });

  it('不低于官方价（ratio >= 1）不出折扣', () => {
    for (const input of ['10', '20']) {
      const p = buildEditPreviewRow(base, draft({ editInput: input, editOfficialInput: '10' }));
      expect(officialDealOf(p), `input=${input}`).toBeNull();
    }
  });

  it('count 型：不出折扣、不判免费（即便价格为 0）', () => {
    const p = buildEditPreviewRow(
      row({ input_price: 0, output_price: 0, price_type: 'count' }),
      draft({ editType: 'count', editInput: '0', editCountPrice: '0' }),
    );
    expect(officialDealOf(p)).toBeNull();
    expect(isFreeModel(p)).toBe(false);
  });
});

describe('纯函数：免费判据与双计价', () => {
  it('free 型为免费；token 全 0 为免费', () => {
    expect(isFreeModel(row({ price_type: 'free', input_price: 0, output_price: 0 }))).toBe(true);
    expect(isFreeModel(row({ price_type: 'token', input_price: 0, output_price: 0 }))).toBe(true);
  });

  it('双计价：token 全 0 但有正按次价 → 不算免费', () => {
    expect(
      isFreeModel(row({ price_type: 'token', input_price: 0, output_price: 0, count_price: 0.5 })),
    ).toBe(false);
  });

  it('编辑态清空按次价：预览行不被旧 effective_count_price 覆盖，才变免费', () => {
    const original = row({
      price_type: 'token',
      input_price: 0,
      output_price: 0,
      count_price: 0.5,
      effective_count_price: 0.5,
    });
    const keep = buildEditPreviewRow(original, draft({ editCountPrice: '0.5' }));
    expect(keep.effective_count_price).toBeUndefined();
    expect(isFreeModel(keep)).toBe(false);
    const cleared = buildEditPreviewRow(original, draft({ editCountPrice: '' }));
    expect(isFreeModel(cleared)).toBe(true);
  });

  it('缓存价为正 → 不算免费；编辑清空缓存才免费', () => {
    const original = row({
      price_type: 'token',
      input_price: 0,
      output_price: 0,
      cache_price: 2,
    });
    expect(isFreeModel(original)).toBe(false);
    expect(isFreeModel(buildEditPreviewRow(original, draft({ editCache: '' })))).toBe(true);
  });
});

// ------------------------- 组件级：实时交互 -------------------------

describe('组件级：编辑态实时折扣（未保存）', () => {
  it('填官方输出价 → 输出价命中即时显示折扣；清空官方价即时消失', async () => {
    setAdmin();
    stubPricing({
      models: [row({ model_name: 'live-out', input_price: 5, output_price: 5 })],
      ...meta(),
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('live-out')).toBeTruthy());
    expect(rowOf('live-out').querySelector('.mpg-official-badge')).toBeNull();

    fireEvent.click(within(rowOf('live-out')).getByRole('button', { name: '编辑价格' }));
    const officialOutput = (await screen.findByLabelText(
      '官方输出价（元 / 百万 Token，可空）',
    )) as HTMLInputElement;

    fireEvent.change(officialOutput, { target: { value: '10' } });
    await waitFor(() =>
      expect(within(rowOf('live-out')).getByText('官方价 5 折')).toBeTruthy(),
    );

    fireEvent.change(officialOutput, { target: { value: '' } });
    await waitFor(() =>
      expect(rowOf('live-out').querySelector('.mpg-official-badge')).toBeNull(),
    );
  });

  it('编辑态改模型倍率：折扣随实付价实时变化', async () => {
    setAdmin();
    stubPricing({
      models: [row({ model_name: 'live-ratio', input_price: 5, output_price: 5 })],
      ...meta(),
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('live-ratio')).toBeTruthy());
    fireEvent.click(within(rowOf('live-ratio')).getByRole('button', { name: '编辑价格' }));

    const officialInput = (await screen.findByLabelText(
      '官方输入价（元 / 百万 Token，可空）',
    )) as HTMLInputElement;
    fireEvent.change(officialInput, { target: { value: '10' } });
    await waitFor(() =>
      expect(within(rowOf('live-ratio')).getByText('官方价 5 折')).toBeTruthy(),
    );

    const ratioInput = screen.getByLabelText('模型倍率（缺省 1.0）') as HTMLInputElement;
    fireEvent.change(ratioInput, { target: { value: '0.5' } });
    await waitFor(() =>
      expect(within(rowOf('live-ratio')).getByText('官方价 2.5 折')).toBeTruthy(),
    );
  });

  it('取消编辑后徽标回退到持久化值（未保存的折扣消失）', async () => {
    setAdmin();
    stubPricing({
      models: [row({ model_name: 'cancel-revert', input_price: 5, output_price: 5 })],
      ...meta(),
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('cancel-revert')).toBeTruthy());
    fireEvent.click(within(rowOf('cancel-revert')).getByRole('button', { name: '编辑价格' }));

    const officialInput = (await screen.findByLabelText(
      '官方输入价（元 / 百万 Token，可空）',
    )) as HTMLInputElement;
    fireEvent.change(officialInput, { target: { value: '10' } });
    await waitFor(() =>
      expect(within(rowOf('cancel-revert')).getByText('官方价 5 折')).toBeTruthy(),
    );

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() =>
      expect(rowOf('cancel-revert').querySelector('.mpg-official-badge')).toBeNull(),
    );
  });

  it('已定价行编辑成全 0 → 免费徽标实时出现、折扣徽标消失', async () => {
    setAdmin();
    stubPricing({
      models: [
        row({
          model_name: 'paid-to-free',
          input_price: 2,
          output_price: 4,
          official_input_price: 10,
        }),
      ],
      ...meta(),
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('paid-to-free')).toBeTruthy());
    expect(rowOf('paid-to-free').querySelector('.mpg-free-badge')).toBeNull();

    fireEvent.click(within(rowOf('paid-to-free')).getByRole('button', { name: '编辑价格' }));
    fireEvent.change(await screen.findByLabelText('输入价格（元 / 百万 Token）'), {
      target: { value: '0' },
    });
    fireEvent.change(screen.getByLabelText('输出价格（元 / 百万 Token）'), {
      target: { value: '0' },
    });

    await waitFor(() => {
      const r = rowOf('paid-to-free');
      expect(r.querySelector('.mpg-free-badge')).not.toBeNull();
      expect(r.querySelector('.mpg-official-badge')).toBeNull();
    });
  });

  it('跨行隔离：编辑 A 的徽标不影响 B', async () => {
    setAdmin();
    stubPricing({
      models: [
        row({ model_name: 'iso-a', input_price: 5, output_price: 5 }),
        row({ model_name: 'iso-b', input_price: 7, output_price: 7 }),
      ],
      ...meta(),
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('iso-a')).toBeTruthy());

    fireEvent.click(within(rowOf('iso-a')).getByRole('button', { name: '编辑价格' }));
    fireEvent.change(await screen.findByLabelText('官方输入价（元 / 百万 Token，可空）'), {
      target: { value: '10' },
    });
    await waitFor(() =>
      expect(within(rowOf('iso-a')).getByText('官方价 5 折')).toBeTruthy(),
    );
    expect(rowOf('iso-b').querySelector('.mpg-official-badge')).toBeNull();
  });
});

// ------------------------- 组件级：免费徽标外观与视图 -------------------------

describe('组件级：免费徽标（pill，不是价格列绿字）', () => {
  it('客户视图：免费徽标在模型名单元格（.mpg-free-badge），价格列是独立绿字（.mpg-free）', async () => {
    stubPricing({
      models: [
        row({ model_name: 'free-pill', input_price: 0, output_price: 0, price_type: 'token' }),
      ],
      ...meta(),
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('free-pill')).toBeTruthy());

    const r = rowOf('free-pill');
    const pill = r.querySelector('.mpg-free-badge');
    expect(pill).not.toBeNull();
    expect(pill?.textContent).toBe('免费');
    const priceCellFree = r.querySelector('.mpg-free');
    expect(priceCellFree).not.toBeNull();
    expect(priceCellFree).not.toBe(pill);
    expect(r.querySelector('.mpg-official-badge')).toBeNull();
  });

  it('管理员默认（客户视图 4 列，未开 showAll）也显示免费徽标', async () => {
    setAdmin();
    stubPricing({
      models: [
        row({
          model_name: 'admin-default-free',
          input_price: 0,
          output_price: 0,
          price_type: 'free',
        }),
      ],
      ...meta(),
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('admin-default-free')).toBeTruthy());
    expect(rowOf('admin-default-free').querySelector('.mpg-free-badge')).not.toBeNull();
  });

  it('已下架免费行（管理员宽表）：免费徽标与「已下架」标记共存', async () => {
    setAdmin();
    stubPricing({
      models: [
        row({
          model_name: 'delisted-free',
          input_price: 0,
          output_price: 0,
          price_type: 'token',
          listed: false,
        }),
      ],
      ...meta(),
    });
    renderPage();
    fireEvent.click(await screen.findByRole('switch', { name: '显示未定价 / 已下架' }));

    await waitFor(() => {
      const r = rowOf('delisted-free');
      expect(r.querySelector('.mpg-free-badge')).not.toBeNull();
      expect(r.querySelector('.mpg-delisted-tag')).not.toBeNull();
    });
  });

  it('免费模型带官方价也绝不显示折扣徽标（互斥）', async () => {
    stubPricing({
      models: [
        row({
          model_name: 'free-with-official',
          input_price: 0,
          output_price: 0,
          price_type: 'token',
          official_input_price: 10,
          official_output_price: 10,
        }),
      ],
      ...meta(),
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('free-with-official')).toBeTruthy());
    const r = rowOf('free-with-official');
    expect(r.querySelector('.mpg-free-badge')).not.toBeNull();
    expect(r.querySelector('.mpg-official-badge')).toBeNull();
  });

  it('双计价（token 全 0 + 正按次价）不显示免费徽标', async () => {
    stubPricing({
      models: [
        row({
          model_name: 'dual-price',
          input_price: 0,
          output_price: 0,
          price_type: 'token',
          count_price: 0.5,
          effective_count_price: 0.5,
        }),
      ],
      ...meta(),
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('dual-price')).toBeTruthy());
    expect(rowOf('dual-price').querySelector('.mpg-free-badge')).toBeNull();
  });

  it('长模型名：徽标与名称共存、名称带 title 全名', async () => {
    const longName = 'vendor/' + 'x'.repeat(120) + '-very-long-model-name';
    stubPricing({
      models: [
        row({ model_name: longName, input_price: 0, output_price: 0, price_type: 'free' }),
      ],
      ...meta(),
    });
    renderPage();
    const nameEl = await screen.findByText(longName);
    expect(nameEl.getAttribute('title')).toBe(longName);
    expect(rowOf(longName).querySelector('.mpg-free-badge')).not.toBeNull();
  });
});

describe('组件级：未定价 ≠ 免费', () => {
  it('未定价行（priced=false）显示「未定价」标记，不显示免费徽标', async () => {
    setAdmin();
    stubPricing({
      models: [
        row({
          model_name: 'unpriced-row',
          priced: false,
          price_type: undefined,
          input_price: null,
          output_price: null,
          count_price: null,
        }),
      ],
      ...meta(),
    });
    renderPage();
    fireEvent.click(await screen.findByRole('switch', { name: '显示未定价 / 已下架' }));
    await waitFor(() => expect(screen.getByText('unpriced-row')).toBeTruthy());

    const r = rowOf('unpriced-row');
    expect(r.querySelector('.mpg-unpriced-tag')).not.toBeNull();
    expect(r.querySelector('.mpg-free-badge')).toBeNull();
    expect(r.querySelector('.mpg-official-badge')).toBeNull();
  });
});

describe('price editor payload characterization', () => {
  it('omits blank ratio, explicitly clears blank prices, and lists a new model', () => {
    expect(serializePriceEdit(draft({ editInput: '', editOutput: '  ', editCache: '', editCountPrice: '', editRatio: '',
      editOfficialInput: '', editOfficialOutput: '0', editOfficialCache: '' }), true)).toEqual({ payload: {
      input_price: 0, output_price: 0, cache_price: null, count_price: null, price_type: 'token',
      official_input_price: null, official_output_price: 0, official_cache_price: null, listed: true,
    } });
  });

  it('preserves raw per-call amounts; free ignores stale billing fields without clearing official registrations', () => {
    const shared = { editInput: '3.125', editOutput: '99', editCache: '88', editCountPrice: '0.125',
      editRatio: '0', editOfficialInput: '11', editOfficialOutput: '', editOfficialCache: '' };
    expect(serializePriceEdit(draft({ ...shared, editType: 'count' }), false)).toEqual({ payload: {
      input_price: 3.125, output_price: 0, cache_price: null, count_price: 0.125, price_type: 'count',
      model_ratio: 0, official_input_price: 11, official_output_price: null, official_cache_price: null,
    } });
    expect(serializePriceEdit(draft({ ...shared, editType: 'free' }), false)).toEqual({ payload: {
      input_price: 0, output_price: 0, cache_price: null, count_price: null, price_type: 'free',
      model_ratio: 0, official_input_price: 11, official_output_price: null, official_cache_price: null,
    } });
  });
});
