/**
 * ModelPricePage 徽标回归 —— 「折扣随编辑值实时计算 + 免费模型醒目徽标」。
 *
 * 覆盖：
 * 1. 纯函数 `buildEditPreviewRow`：由表单草稿构造预览行，规则与保存语义一致
 *    （空串价格=0 / 官方价空=null / cache 空=null / 倍率空回落 row.model_ratio /
 *    free 归零 / count 不出折扣），配合 `officialDealOf` 得到实时折扣；
 * 2. 纯函数 `isFreeModel`：free 型 或 token 零计费（与价格单元格同口径）；
 * 3. 组件级：
 *    - 编辑中填官方价 10、售价 5 → **未保存**即出现「官方价 5 折」；改售价 20 → 实时消失；
 *    - 编辑中切 editType=free → 免费徽标出现且折扣徽标消失；
 *    - 非编辑的免费模型（price_type=free / token 全 0）显示免费徽标（客户视图 + 管理宽表）；
 *    - 免费模型即便登记官方价也不显示折扣徽标；
 *    - count 型不出折扣、也不出免费徽标。
 *
 * 接口按 request 层真实路径打桩，语言钉死 zh。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from 'i18next';
import { ToastProvider } from '../components/Toast';
import ModelPricePage, {
  buildEditPreviewRow,
  isFreeModel,
  officialDealOf,
  type PriceEditDraft,
} from './ModelPricePage';
import { i18nReady } from '../i18n';

function renderPage(): ReturnType<typeof render> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ModelPricePage />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function setAdmin(): void {
  localStorage.setItem('role', 'admin');
}

let fetchMock: ReturnType<typeof vi.fn>;

function stubPricingApi(data: unknown): void {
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

/** 取某模型所在主数据行（模型名只出现在主行）。 */
function rowOf(model: string): HTMLElement {
  const node = screen.getByText(model).closest('tr');
  expect(node).toBeTruthy();
  return node as HTMLElement;
}

function pricingMeta(): Record<string, unknown> {
  return { currencies: { USD: 1, CNY: 7.3 }, user_group_ratio: 1, user_billing_mode: 'token' };
}

/** 空白草稿（各字段按需覆盖）。 */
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

describe('buildEditPreviewRow — 预览行与保存语义一致', () => {
  const base = { model_name: 'm', input_price: 2, output_price: 4, price_type: 'token' };

  it('售价 5 + 官方输入价 10 → 预览折扣 5 折；售价 20 → 无折扣', () => {
    const p5 = buildEditPreviewRow(
      base,
      draft({ editInput: '5', editOutput: '4', editOfficialInput: '10' }),
    );
    expect(p5.input_price).toBe(5);
    expect(p5.official_input_price).toBe(10);
    expect(officialDealOf(p5)?.label).toBe('5 折');

    const p20 = buildEditPreviewRow(
      base,
      draft({ editInput: '20', editOutput: '4', editOfficialInput: '10' }),
    );
    expect(officialDealOf(p20)).toBeNull();
  });

  it('空价格 = 0、官方价空 = null、cache 空 = null；倍率空回落 row.model_ratio', () => {
    const p = buildEditPreviewRow(
      { ...base, model_ratio: 2 },
      draft({ editInput: '', editOutput: '', editCache: '', editOfficialInput: '' }),
    );
    expect(p.input_price).toBe(0);
    expect(p.output_price).toBe(0);
    expect(p.cache_price).toBeNull();
    expect(p.official_input_price).toBeNull();
    expect(p.model_ratio).toBe(2);
  });

  it('倍率非空覆盖；空串回落', () => {
    expect(
      buildEditPreviewRow(base, draft({ editRatio: '0.5' })).model_ratio,
    ).toBe(0.5);
    expect(
      buildEditPreviewRow({ ...base, model_ratio: 3 }, draft({ editRatio: 'abc' })).model_ratio,
    ).toBe(3);
  });

  it('官方价 ≤ 0 不出折扣', () => {
    const p = buildEditPreviewRow(
      base,
      draft({ editInput: '5', editOfficialInput: '0' }),
    );
    expect(officialDealOf(p)).toBeNull();
  });

  it('editType=free：输入输出归 0、cache/count=null，isFreeModel 为真', () => {
    const p = buildEditPreviewRow(
      base,
      draft({ editType: 'free', editInput: '9', editCache: '3', editCountPrice: '1' }),
    );
    expect(p.price_type).toBe('free');
    expect(p.input_price).toBe(0);
    expect(p.output_price).toBe(0);
    expect(p.cache_price).toBeNull();
    expect(p.count_price).toBeNull();
    expect(isFreeModel(p)).toBe(true);
  });

  it('editType=count：不出折扣、不判免费', () => {
    const p = buildEditPreviewRow(
      base,
      draft({ editType: 'count', editInput: '2.5', editOfficialInput: '25' }),
    );
    expect(officialDealOf(p)).toBeNull();
    expect(isFreeModel(p)).toBe(false);
  });
});

describe('isFreeModel — free 型 或 token 零计费', () => {
  it('free 型为真；token 全 0 为真；有正缓存/正按次价为假；count 为假', () => {
    expect(isFreeModel({ model_name: 'a', price_type: 'free' })).toBe(true);
    expect(
      isFreeModel({ model_name: 'a', price_type: 'token', input_price: 0, output_price: 0 }),
    ).toBe(true);
    expect(
      isFreeModel({
        model_name: 'a',
        price_type: 'token',
        input_price: 0,
        output_price: 0,
        cache_price: 1,
      }),
    ).toBe(false);
    expect(
      isFreeModel({
        model_name: 'a',
        price_type: 'token',
        input_price: 0,
        output_price: 0,
        count_price: 0.5,
      }),
    ).toBe(false);
    expect(
      isFreeModel({ model_name: 'a', price_type: 'count', input_price: 0, output_price: 0 }),
    ).toBe(false);
  });
});

describe('ModelPricePage — 编辑态实时徽标', () => {
  it('填官方输入价 10、售价 5：未保存即出现「官方价 5 折」；改售价 20 实时消失', async () => {
    setAdmin();
    stubPricingApi({
      models: [
        { model_name: 'live-discount', input_price: 5, output_price: 10, price_type: 'token' },
      ],
      ...pricingMeta(),
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('live-discount')).toBeTruthy());

    const row = rowOf('live-discount');
    // 初始无官方价 → 无折扣徽标
    expect(row.querySelector('.mpg-official-badge')).toBeNull();

    fireEvent.click(within(row).getByRole('button', { name: '编辑价格' }));
    const officialInput = (await screen.findByLabelText(
      '官方输入价（元 / 百万 Token，可空）',
    )) as HTMLInputElement;

    // 填官方输入价 10：售价仍是预填的 5 → 实时 5 折（未保存）
    fireEvent.change(officialInput, { target: { value: '10' } });
    await waitFor(() => {
      expect(within(rowOf('live-discount')).getByText('官方价 5 折')).toBeTruthy();
    });

    // 改售价 20：20 / 10 = 2 ≥ 1 → 折扣实时消失
    fireEvent.change(screen.getByLabelText('输入价格（元 / 百万 Token）'), {
      target: { value: '20' },
    });
    await waitFor(() => {
      expect(rowOf('live-discount').querySelector('.mpg-official-badge')).toBeNull();
    });
  });

  it('编辑中切 editType=free：免费徽标出现、折扣徽标消失', async () => {
    setAdmin();
    stubPricingApi({
      models: [
        {
          model_name: 'to-free',
          input_price: 2.5,
          output_price: 10,
          price_type: 'token',
          official_input_price: 25, // 2.5 / 25 = 1 折
        },
      ],
      ...pricingMeta(),
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('to-free')).toBeTruthy());
    expect(rowOf('to-free').querySelector('.mpg-official-badge')).not.toBeNull();

    fireEvent.click(within(rowOf('to-free')).getByRole('button', { name: '编辑价格' }));
    await screen.findByLabelText('计价方式');
    fireEvent.change(screen.getByLabelText('计价方式'), { target: { value: 'free' } });

    await waitFor(() => {
      const row = rowOf('to-free');
      expect(row.querySelector('.mpg-free-badge')).not.toBeNull();
      expect(row.querySelector('.mpg-official-badge')).toBeNull();
    });
  });
});

describe('ModelPricePage — 非编辑的免费徽标', () => {
  it('客户视图：free 型与 token 全 0 都显示免费徽标（且无折扣徽标）', async () => {
    stubPricingApi({
      models: [
        { model_name: 'free-type', input_price: 0, output_price: 0, price_type: 'free' },
        { model_name: 'zero-token', input_price: 0, output_price: 0, price_type: 'token' },
      ],
      ...pricingMeta(),
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('free-type')).toBeTruthy());

    for (const model of ['free-type', 'zero-token']) {
      const row = rowOf(model);
      const badge = row.querySelector('.mpg-free-badge');
      expect(badge).not.toBeNull();
      expect(badge?.textContent).toBe('免费');
      expect(row.querySelector('.mpg-official-badge')).toBeNull();
    }
  });

  it('管理宽表（showAll）：免费徽标同样显示', async () => {
    setAdmin();
    stubPricingApi({
      models: [
        { model_name: 'free-wide', input_price: 0, output_price: 0, price_type: 'free' },
      ],
      ...pricingMeta(),
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('free-wide')).toBeTruthy());

    fireEvent.click(screen.getByRole('switch', { name: '显示未定价 / 已下架' }));
    await waitFor(() =>
      expect(rowOf('free-wide').querySelector('.mpg-free-badge')).not.toBeNull(),
    );
  });

  it('免费模型即使有官方价也不显示折扣徽标', async () => {
    stubPricingApi({
      models: [
        {
          model_name: 'free-official',
          input_price: 2.5,
          output_price: 0,
          price_type: 'free',
          official_input_price: 25,
        },
      ],
      ...pricingMeta(),
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('free-official')).toBeTruthy());

    const row = rowOf('free-official');
    expect(row.querySelector('.mpg-free-badge')).not.toBeNull();
    expect(row.querySelector('.mpg-official-badge')).toBeNull();
  });

  it('count 型：既不出折扣徽标也不出免费徽标', async () => {
    stubPricingApi({
      models: [
        {
          model_name: 'count-model',
          input_price: 2.5,
          price_type: 'count',
          official_input_price: 25,
        },
      ],
      ...pricingMeta(),
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('count-model')).toBeTruthy());

    const row = rowOf('count-model');
    expect(row.querySelector('.mpg-official-badge')).toBeNull();
    expect(row.querySelector('.mpg-free-badge')).toBeNull();
  });
});
