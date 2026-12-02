/**
 * ModelPricePage 单测 —— 守卫价格页的判据（2026-12：CNY / 百万 token + 双计价）：
 *
 * 1. **价格换算**：后端 raw 已是 CNY 基准（token = CNY/百万；count = CNY/次）。
 *    - CNY 视图恒原值；单位：1M 原样、1K ÷1000（token 才缩放）；
 *    - USD 视图 = CNY ÷ 汇率（`toDisplayPrice` 新语义）；
 *    - **按次价**：与 token 单位无关，切 1K/1M 恒不变；
 *    - 汇率兜底：后端 currencies.CNY=0 时 USD 视图用 7.3 兜底。
 * 2. **缓存价同列三行布局**：输入 / 输出 / 缓存同一单元格；缓存价弱化色；
 *    未配置显示「—」并带 hover 提示「未配置缓存价」；free 绝不显示 0。
 * 3. **双计价**：按量价（输入/输出/缓存）+ 按次价（count_price，旧 count 型
 *    回退 input_price，未配置「—」+ hover）；顶部横幅按 user_billing_mode
 *    显示「你当前按【按量/按次】计费」（缺省按量）。
 * 4. **筛选栏**：搜索 / 计价类型分段 / 有缓存价分段 / 货币 / 单位 / 排序；
 *    混合计价视图下价格排序禁用并退化为模型名升序。
 * 5. **管理端行内改价**：保存 CNY 原值直传（含 count_price，空 = null）；
 *    设为免费；非 admin 三列极简表、无编辑入口。
 *
 * 接口按 request 层真实路径打桩（GET `/api/pricing/public`，POST `/api/models/price`）。
 * 语言钉死 zh。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from 'i18next';
import { ToastProvider } from '../components/Toast';
import ModelPricePage, {
  priceTypeOf,
  unitScaleFromMillion,
  toDisplayPrice,
  currencySymbol,
  normalizeBillingMode,
  hasCachePrice,
  countPriceOf,
} from './ModelPricePage';
import { i18nReady } from '../i18n';

/** 每个用例独立 QueryClient（retry=false 让失败即时可见） */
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

/** 设为管理员（isAdmin 读 localStorage 'role'）。 */
function setAdmin(): void {
  localStorage.setItem('role', 'admin');
}

/**
 * 标准打桩数据（CNY / 百万 token 口径 + 双计价）：
 * - gpt-4o-mini：token，含缓存价 + count_price；
 * - glm-4-plus：token，无缓存价、无按次价；
 * - gpt-image-1：count（input_price = 每次价，count_price 缺省）；
 * - free-demo：free。
 * CNY 汇率取 2.5 使 USD 视图可整除。
 */
const PRICING_DATA = {
  models: [
    {
      model_name: 'gpt-4o-mini',
      input_price: 2.5,
      output_price: 10,
      cache_price: 1.25,
      count_price: 0.4,
      price_type: 'token',
      capabilities: ['tools'],
      context_length: 128000,
    },
    {
      model_name: 'glm-4-plus',
      input_price: 10,
      output_price: 30,
      cache_price: null,
      count_price: null,
      price_type: 'token',
      capabilities: [],
      context_length: 64000,
    },
    {
      model_name: 'gpt-image-1',
      input_price: 0.5,
      price_type: 'count',
    },
    {
      model_name: 'free-demo',
      input_price: 0,
      output_price: 0,
      price_type: 'free',
    },
  ],
  currencies: { USD: 1, CNY: 2.5 },
  group_ratio: { default: 1, vip: 2 },
  user_billing_mode: 'token',
};

let fetchMock: ReturnType<typeof vi.fn>;

function stubPricingApi(data: unknown = PRICING_DATA): void {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (String(url).includes('/api/models/price')) {
      return jsonResponse({ success: true, data: {} });
    }
    if (String(url).includes('/api/pricing/public')) {
      return jsonResponse({ success: true, data });
    }
    throw new Error(`unexpected fetch: ${url} ${init?.method ?? ''}`);
  });
}

/** 取某模型所在数据行（模型名只在表格里出现一次，可安全定位）。 */
function rowOf(model: string): HTMLElement {
  const node = screen.getByText(model).closest('tr');
  expect(node).toBeTruthy();
  return node as HTMLElement;
}

/** 按表格行序取模型名（.mpg-model 是每行模型名 span，详情行里没有）。 */
function modelOrder(): string[] {
  return Array.from(document.querySelectorAll('.mpg-table tbody .mpg-model')).map(
    (n) => n.textContent ?? '',
  );
}

/** 当前拉取 /api/pricing/public 的次数（换算零网络断言用）。 */
function pricingFetchCount(): number {
  return fetchMock.mock.calls.filter((c) => String(c[0]).includes('/api/pricing/public')).length;
}

/** 取一次 upsertModelPrice 的请求体（POST /api/models/price）。 */
function lastPriceUpsertBody(): Record<string, unknown> | undefined {
  const call = fetchMock.mock.calls.find(
    (c) => String(c[0]).includes('/api/models/price') && (c[1] as RequestInit | undefined)?.method === 'POST',
  );
  if (!call) return undefined;
  const body = (call[1] as RequestInit).body;
  return typeof body === 'string' ? (JSON.parse(body) as Record<string, unknown>) : undefined;
}

/** 计价类型分段控件（tablist aria-label=计价类型）。 */
function priceTypeTablist(): HTMLElement {
  return screen.getByRole('tablist', { name: '计价类型' });
}

/** 缓存价分段控件（tablist aria-label=缓存价筛选）。 */
function cacheTablist(): HTMLElement {
  return screen.getByRole('tablist', { name: '缓存价筛选' });
}

beforeEach(async () => {
  await i18nReady;
  localStorage.clear();
  localStorage.setItem('i18n_lang', 'zh');
  await i18n.changeLanguage('zh');
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ModelPricePage — 纯函数', () => {
  it('unitScaleFromMillion 1M=×1、1K=÷1000（方向与旧 unitScale 相反）', () => {
    expect(unitScaleFromMillion('1m')).toBe(1);
    expect(unitScaleFromMillion('1k')).toBeCloseTo(0.001, 12);
  });

  it('toDisplayPrice：CNY 原值、USD=÷汇率、token 按单位缩放、count 不缩放、缺价 null', () => {
    // CNY 视图恒原值
    expect(toDisplayPrice(2.5, 7.2, '1m')).toBe(2.5);
    expect(toDisplayPrice(2.5, 7.2, '1k')).toBeCloseTo(0.0025, 12);
    // USD 视图 = CNY ÷ 汇率
    expect(toDisplayPrice(2.5, 2.5, '1m', false, 'USD')).toBeCloseTo(1, 12);
    expect(toDisplayPrice(2.5, 2.5, '1k', false, 'USD')).toBeCloseTo(0.001, 12);
    // count（skipUnit）：单位无关，只做货币换算
    expect(toDisplayPrice(0.5, 7.2, '1m', true)).toBe(0.5);
    expect(toDisplayPrice(0.5, 7.2, '1k', true)).toBe(0.5);
    expect(toDisplayPrice(0.5, 2.5, '1m', true, 'USD')).toBeCloseTo(0.2, 12);
    // 缺价 → null（不显示 0）
    expect(toDisplayPrice(null, 1, '1k')).toBeNull();
    expect(toDisplayPrice(undefined, 1, '1k')).toBeNull();
    // USD 视图汇率非法（0）→ null（避免除零）
    expect(toDisplayPrice(2.5, 0, '1m', false, 'USD')).toBeNull();
  });

  it('currencySymbol 区分 JPY（JP¥）与 CNY（¥）', () => {
    expect(currencySymbol('USD')).toBe('$');
    expect(currencySymbol('CNY')).toBe('¥');
    expect(currencySymbol('JPY')).toBe('JP¥');
    expect(currencySymbol('XYZ')).toBe('XYZ ');
  });

  it('priceTypeOf：未知/缺省按 token', () => {
    expect(priceTypeOf('token')).toBe('token');
    expect(priceTypeOf('count')).toBe('count');
    expect(priceTypeOf('free')).toBe('free');
    expect(priceTypeOf(undefined)).toBe('token');
    expect(priceTypeOf('')).toBe('token');
  });

  it('normalizeBillingMode：只认 count，其余（缺失/未知）按 token', () => {
    expect(normalizeBillingMode('count')).toBe('count');
    expect(normalizeBillingMode('token')).toBe('token');
    expect(normalizeBillingMode(undefined)).toBe('token');
    expect(normalizeBillingMode(null)).toBe('token');
    expect(normalizeBillingMode('weird')).toBe('token');
  });

  it('hasCachePrice：非空有限且 > 0；0/null/缺失均视为未配置', () => {
    expect(hasCachePrice({ model_name: 'a', cache_price: 1.25 })).toBe(true);
    expect(hasCachePrice({ model_name: 'a', cache_price: 0 })).toBe(false);
    expect(hasCachePrice({ model_name: 'a', cache_price: null })).toBe(false);
    expect(hasCachePrice({ model_name: 'a' })).toBe(false);
  });

  it('countPriceOf：count_price 优先；旧 count 型回退 input_price；token 未配 → null', () => {
    expect(countPriceOf({ model_name: 'a', count_price: 0.4, input_price: 2.5 })).toBe(0.4);
    expect(countPriceOf({ model_name: 'a', input_price: 0.5, price_type: 'count' })).toBe(0.5);
    expect(countPriceOf({ model_name: 'a', count_price: 0.9, input_price: 0.5, price_type: 'count' })).toBe(0.9);
    expect(countPriceOf({ model_name: 'a', input_price: 2.5, price_type: 'token' })).toBeNull();
    expect(countPriceOf({ model_name: 'a', price_type: 'free' })).toBeNull();
  });
});

describe('ModelPricePage — 价格换算与展示', () => {
  it('默认 CNY / 1M：按量价三行（输入/输出/缓存）+ 表头单位', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    expect((screen.getByRole('combobox', { name: '货币' }) as HTMLSelectElement).value).toBe('CNY');
    expect(screen.getByRole('columnheader', { name: '按量价（¥/百万 Token）' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '按次价（¥/次）' })).toBeTruthy();

    const row = rowOf('gpt-4o-mini');
    expect(within(row).getByText('输入')).toBeTruthy();
    expect(within(row).getByText('输出')).toBeTruthy();
    expect(within(row).getByText('缓存')).toBeTruthy();
    expect(within(row).getByText('¥2.5')).toBeTruthy();
    expect(within(row).getByText('¥10')).toBeTruthy();
    expect(within(row).getByText('¥1.25')).toBeTruthy();
    expect(within(row).getByTitle('命中上下文缓存时的输入价（通常远低于常规输入价）')).toBeTruthy();
  });

  it('切换 1K：按量价 ÷1000，表头单位随动，不重新请求接口', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '每 1K' }));

    await waitFor(() => {
      expect(screen.getByRole('columnheader', { name: '按量价（¥/千 Token）' })).toBeTruthy();
      const row = rowOf('gpt-4o-mini');
      expect(within(row).getByText('¥0.0025')).toBeTruthy();
      expect(within(row).getByText('¥0.01')).toBeTruthy();
      expect(within(row).getByText('¥0.00125')).toBeTruthy();
    });
    expect(pricingFetchCount()).toBe(1);
  });

  it('按次价不随单位切换缩放（1M / 1K 恒为 ¥0.5）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-image-1')).toBeTruthy());

    let row = rowOf('gpt-image-1');
    expect(within(row).getByText('¥0.5')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '每 1K' }));
    await waitFor(() =>
      expect(screen.getByRole('columnheader', { name: '按量价（¥/千 Token）' })).toBeTruthy(),
    );

    row = rowOf('gpt-image-1');
    expect(within(row).getByText('¥0.5')).toBeTruthy();
    expect(within(row).queryByText('¥500')).toBeNull();
    expect(within(row).queryByText('¥0.0005')).toBeNull();
  });

  it('切到 USD：CNY ÷ 汇率（2.5）展示，按次价只做货币换算，不重新请求', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.change(screen.getByRole('combobox', { name: '货币' }), { target: { value: 'USD' } });

    // 2.5/2.5=1；10/2.5=4；1.25/2.5=0.5
    await waitFor(() => {
      const row = rowOf('gpt-4o-mini');
      expect(within(row).getByText('$1')).toBeTruthy();
      expect(within(row).getByText('$4')).toBeTruthy();
      expect(within(row).getByText('$0.5')).toBeTruthy();
      // count_price：0.4/2.5=0.16
      expect(within(row).getByText('$0.16')).toBeTruthy();
    });
    // count 模型每次价 0.5/2.5=0.2
    expect(within(rowOf('gpt-image-1')).getByText('$0.2')).toBeTruthy();
    expect(pricingFetchCount()).toBe(1);
  });

  it('汇率兜底：后端 currencies.CNY=0 时 USD 视图用 7.3（CNY 视图仍原值）', async () => {
    setAdmin();
    stubPricingApi({
      models: [{ model_name: 'm1', input_price: 7.3, output_price: 14.6, price_type: 'token' }],
      currencies: { USD: 1, CNY: 0 },
      group_ratio: {},
      user_billing_mode: 'token',
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('m1')).toBeTruthy());

    // CNY 视图：原值 7.3（不受汇率影响）
    expect(within(rowOf('m1')).getByText('¥7.3')).toBeTruthy();
    expect(within(rowOf('m1')).getByText('¥14.6')).toBeTruthy();

    fireEvent.change(screen.getByRole('combobox', { name: '货币' }), { target: { value: 'USD' } });
    // 7.3 / 7.3 兜底 = 1；14.6 / 7.3 = 2
    await waitFor(() => {
      expect(within(rowOf('m1')).getByText('$1')).toBeTruthy();
      expect(within(rowOf('m1')).getByText('$2')).toBeTruthy();
    });
  });

  it('币种下拉只含 CNY 与 USD', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const opts = Array.from(
      (screen.getByRole('combobox', { name: '货币' }) as HTMLSelectElement).options,
    ).map((o) => o.value);
    expect(opts).toEqual(['CNY', 'USD']);
  });
});

describe('ModelPricePage — 缓存价与 price_type 三态', () => {
  it('缓存价缺失：显示「—」并 hover 提示「未配置缓存价」', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('glm-4-plus')).toBeTruthy());

    const row = rowOf('glm-4-plus');
    const cacheLine = within(row).getByTitle('未配置缓存价');
    expect(cacheLine.textContent).toContain('缓存');
    expect(cacheLine.textContent).toContain('—');
  });

  it('count 型：按量价「—」（hover 说明按次计费），按次价显示每次价', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-image-1')).toBeTruthy());

    const row = rowOf('gpt-image-1');
    expect(within(row).getByTitle('该模型按次计费，无按量价')).toBeTruthy();
    expect(within(row).getByText('¥0.5')).toBeTruthy();
    expect(within(row).queryByText('¥10')).toBeNull();
  });

  it('free：按量价整格「免费」，按次价「—」（hover：免费模型不产生费用），绝不显示 0', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('free-demo')).toBeTruthy());

    const row = rowOf('free-demo');
    const freeCell = within(row).getByText('免费', { selector: '.mpg-free' });
    expect(freeCell).toBeTruthy();
    expect(within(row).getByTitle('免费模型不产生费用')).toBeTruthy();
    expect(within(row).queryByText('¥0')).toBeNull();
  });

  it('双计价：token 型配了 count_price → 按次价展示；未配 → 「—」+ hover 提示', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    expect(within(rowOf('gpt-4o-mini')).getByText('¥0.4')).toBeTruthy();
    expect(within(rowOf('glm-4-plus')).getByTitle('未配置按次价')).toBeTruthy();
  });
});

describe('ModelPricePage — 计费方式横幅（user_billing_mode）', () => {
  it('token（缺省）：提示「你当前按【按量】计费」', async () => {
    setAdmin();
    stubPricingApi({ ...PRICING_DATA, user_billing_mode: undefined });
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const banner = screen.getByRole('status');
    expect(within(banner).getByText('按量计费')).toBeTruthy();
    expect(within(banner).getByText(/你当前按【按量】计费/)).toBeTruthy();
  });

  it('count：提示「你当前按【按次】计费」', async () => {
    setAdmin();
    stubPricingApi({ ...PRICING_DATA, user_billing_mode: 'count' });
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const banner = screen.getByRole('status');
    expect(within(banner).getByText('按次计费')).toBeTruthy();
    expect(within(banner).getByText(/你当前按【按次】计费/)).toBeTruthy();
  });
});

describe('ModelPricePage — 筛选栏', () => {
  it('计价类型分段：按次只留 count 模型', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.click(within(priceTypeTablist()).getByRole('button', { name: '按次' }));

    await waitFor(() => {
      expect(screen.getByText('gpt-image-1')).toBeTruthy();
      expect(screen.queryByText('gpt-4o-mini')).toBeNull();
      expect(screen.queryByText('free-demo')).toBeNull();
    });
  });

  it('「有缓存价」筛选：只留 cache_price > 0 的模型', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.click(within(cacheTablist()).getByRole('button', { name: '有缓存价' }));

    await waitFor(() => {
      expect(screen.getByText('gpt-4o-mini')).toBeTruthy();
      expect(screen.queryByText('glm-4-plus')).toBeNull();
      expect(screen.queryByText('gpt-image-1')).toBeNull();
      expect(screen.queryByText('free-demo')).toBeNull();
    });
  });

  it('搜索无命中：无匹配结果 + 清除引导（同时清搜索与筛选）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.change(screen.getByRole('textbox', { name: '搜索模型' }), {
      target: { value: '不存在的模型' },
    });

    await waitFor(() => expect(screen.getByText('无匹配结果')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '清除搜索与筛选' }));
    await waitFor(() => {
      expect(screen.queryByText('无匹配结果')).toBeNull();
      expect(screen.getByText('gpt-4o-mini')).toBeTruthy();
    });
  });

  it('空态：后端清单为空 → 暂无可展示的模型（无清除按钮）', async () => {
    setAdmin();
    stubPricingApi({ models: [], currencies: { USD: 1, CNY: 2.5 }, group_ratio: {}, user_billing_mode: 'token' });
    renderPage();
    await waitFor(() => expect(screen.getByText('暂无可展示的模型')).toBeTruthy());
    expect(screen.queryByRole('button', { name: '清除搜索与筛选' })).toBeNull();
  });
});

describe('ModelPricePage — 排序', () => {
  it('混合计价视图：价格排序档位禁用，实际按模型名升序', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const sortSelect = screen.getByRole('combobox', { name: '排序' }) as HTMLSelectElement;
    expect(sortSelect.value).toBe('model');
    const inputAsc = Array.from(sortSelect.options).find((o) => o.value === 'input-asc');
    const outputDesc = Array.from(sortSelect.options).find((o) => o.value === 'output-desc');
    expect(inputAsc?.disabled).toBe(true);
    expect(outputDesc?.disabled).toBe(true);

    expect(modelOrder()).toEqual(['free-demo', 'glm-4-plus', 'gpt-4o-mini', 'gpt-image-1']);
  });

  it('筛选单一计价类型后：默认输入价升序；可切输出价降序 / 模型名', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.click(within(priceTypeTablist()).getByRole('button', { name: '按量' }));

    // 2.5（gpt-4o-mini）< 10（glm-4-plus）
    await waitFor(() => expect(modelOrder()).toEqual(['gpt-4o-mini', 'glm-4-plus']));
    const sortSelect = screen.getByRole('combobox', { name: '排序' }) as HTMLSelectElement;
    expect(sortSelect.value).toBe('input-asc');
    expect(
      Array.from(sortSelect.options).find((o) => o.value === 'input-asc')?.disabled,
    ).toBe(false);

    fireEvent.change(sortSelect, { target: { value: 'output-desc' } });
    await waitFor(() => expect(modelOrder()).toEqual(['glm-4-plus', 'gpt-4o-mini']));

    fireEvent.change(sortSelect, { target: { value: 'model' } });
    await waitFor(() => expect(modelOrder()).toEqual(['glm-4-plus', 'gpt-4o-mini']));
  });

  it('缺价恒排最后：单一类型视图内输入价缺失行落尾', async () => {
    setAdmin();
    stubPricingApi({
      models: [
        { model_name: 'a-token', input_price: 10, output_price: 20, price_type: 'token' },
        { model_name: 'b-null', input_price: null, output_price: 20, price_type: 'token' },
        { model_name: 'c-cheap', input_price: 2, output_price: 20, price_type: 'token' },
      ],
      currencies: { USD: 1, CNY: 2.5 },
      group_ratio: {},
      user_billing_mode: 'token',
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('c-cheap')).toBeTruthy());

    expect(modelOrder()).toEqual(['c-cheap', 'a-token', 'b-null']);
  });
});

describe('ModelPricePage — 管理端行内改价', () => {
  it('admin 看到「编辑价格」；数据行 5 列带 data-col 列名', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    expect(screen.getAllByText('编辑价格').length).toBeGreaterThanOrEqual(1);
    const tds = rowOf('gpt-4o-mini').querySelectorAll('td');
    expect(tds).toHaveLength(5);
    expect(tds[0].getAttribute('data-col')).toBe('模型');
    expect(tds[1].getAttribute('data-col')).toBe('计价类型');
    expect(tds[2].getAttribute('data-col')).toBe('按量价');
    expect(tds[3].getAttribute('data-col')).toBe('按次价');
    expect(tds[4].getAttribute('data-col')).toBe('操作');
  });

  it('非 admin：三列极简表，无编辑入口 / 计价类型列 / 操作列', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    expect(screen.queryByText('编辑价格')).toBeNull();
    expect(screen.queryByRole('columnheader', { name: '操作' })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: '计价类型' })).toBeNull();
    const tds = rowOf('gpt-4o-mini').querySelectorAll('td');
    expect(tds).toHaveLength(3);
    expect(tds[0].getAttribute('data-col')).toBe('模型');
    expect(tds[1].getAttribute('data-col')).toBe('按量价');
    expect(tds[2].getAttribute('data-col')).toBe('按次价');
    // 用户端也能直接看到缓存价（不再藏进详情）
    expect(within(rowOf('gpt-4o-mini')).getByText('¥1.25')).toBeTruthy();
  });

  it('保存：CNY 原值直传（input 改 3、按次价改 0.8）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.click(within(rowOf('gpt-4o-mini')).getByText('编辑价格'));
    await waitFor(() => expect(screen.getByLabelText('输入价格（元 / 百万 Token）')).toBeTruthy());

    fireEvent.change(screen.getByLabelText('输入价格（元 / 百万 Token）'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('按次价（元 / 次，可空）'), { target: { value: '0.8' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(lastPriceUpsertBody()).toBeTruthy());
    expect(lastPriceUpsertBody()).toMatchObject({
      model: 'gpt-4o-mini',
      input_price: 3,
      output_price: 10,
      cache_price: 1.25,
      price_type: 'token',
      count_price: 0.8,
    });
  });

  it('清空按次价 → 传 count_price: null（可空语义）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.click(within(rowOf('gpt-4o-mini')).getByText('编辑价格'));
    await waitFor(() => expect(screen.getByLabelText('按次价（元 / 次，可空）')).toBeTruthy());

    fireEvent.change(screen.getByLabelText('按次价（元 / 次，可空）'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(lastPriceUpsertBody()).toBeTruthy());
    expect(lastPriceUpsertBody()).toMatchObject({ model: 'gpt-4o-mini', count_price: null });
  });

  it('设为免费：传 price_type=free、input/output 归 0，不传 count_price', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.click(within(rowOf('gpt-4o-mini')).getByText('编辑价格'));
    await waitFor(() => expect(screen.getByText('设为免费')).toBeTruthy());
    fireEvent.click(screen.getByText('设为免费'));

    await waitFor(() => expect(lastPriceUpsertBody()).toBeTruthy());
    expect(lastPriceUpsertBody()).toMatchObject({
      model: 'gpt-4o-mini',
      input_price: 0,
      output_price: 0,
      price_type: 'free',
    });
    expect(lastPriceUpsertBody()?.count_price).toBeUndefined();
  });

  it('保存成功后提示「价格已保存」并 invalidate 重新拉取公开定价', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    const before = pricingFetchCount();

    fireEvent.click(within(rowOf('gpt-4o-mini')).getByText('编辑价格'));
    await waitFor(() => expect(screen.getByLabelText('输入价格（元 / 百万 Token）')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(screen.getByText('价格已保存')).toBeTruthy());
    await waitFor(() => expect(pricingFetchCount()).toBeGreaterThan(before));
  });
});

describe('ModelPricePage — 展示偏好持久化', () => {
  it('初始读 localStorage：{currency:USD, unit:1k} 生效（$ + 每 1K）', async () => {
    setAdmin();
    localStorage.setItem('mpg:display', JSON.stringify({ currency: 'USD', unit: '1k' }));
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    // USD 视图 2.5/2.5=1 @1M，@1K = 0.001
    const row = rowOf('gpt-4o-mini');
    expect(within(row).getByText('$0.001')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '按量价（$/千 Token）' })).toBeTruthy();
    expect((screen.getByRole('combobox', { name: '货币' }) as HTMLSelectElement).value).toBe('USD');
  });

  it('非法持久化值收敛：currency 不在可选清单 → CNY；unit 非法 → 默认 1M', async () => {
    setAdmin();
    localStorage.setItem('mpg:display', JSON.stringify({ currency: 'XXX', unit: 'bad' }));
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    await waitFor(() =>
      expect((screen.getByRole('combobox', { name: '货币' }) as HTMLSelectElement).value).toBe('CNY'),
    );
    const row = rowOf('gpt-4o-mini');
    await waitFor(() => expect(within(row).getByText('¥2.5')).toBeTruthy());
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem('mpg:display') ?? '{}')).toEqual({
        currency: 'CNY',
        unit: '1m',
      });
    });
  });

  it('切换单位后写回 localStorage；缺省币种为 CNY', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '每 1K' }));
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem('mpg:display') ?? '{}')).toEqual({
        currency: 'CNY',
        unit: '1k',
      });
    });
    fireEvent.click(screen.getByRole('button', { name: '每 1M' }));
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem('mpg:display') ?? '{}')).toEqual({
        currency: 'CNY',
        unit: '1m',
      });
    });
  });

  it('货币切换也写回 localStorage', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.change(screen.getByRole('combobox', { name: '货币' }), { target: { value: 'USD' } });
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem('mpg:display') ?? '{}')).toEqual({
        currency: 'USD',
        unit: '1m',
      });
    });
  });
});

describe('ModelPricePage — 提示、详情与错误态', () => {
  it('group_ratio 非空时显示基准价结算说明', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    expect(screen.getByText('表价为基准价；实际账单按您所在用户组倍率结算')).toBeTruthy();
  });

  it('group_ratio 为空时不显示基准价说明', async () => {
    setAdmin();
    stubPricingApi({ ...PRICING_DATA, group_ratio: {} });
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    expect(screen.queryByText('表价为基准价；实际账单按您所在用户组倍率结算')).toBeNull();
  });

  it('点击模型名展开详情行：上下文长度 / 能力标签', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /gpt-4o-mini/ }));

    await waitFor(() => {
      expect(screen.getByText('上下文长度')).toBeTruthy();
      expect(screen.getByText('模型能力')).toBeTruthy();
      expect(screen.getByText('tools')).toBeTruthy();
    });
    expect(screen.getByRole('button', { name: /gpt-4o-mini/ }).getAttribute('aria-expanded')).toBe('true');
  });

  it('接口失败：渲染错误提示条，不静默显示空表', async () => {
    setAdmin();
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/api/pricing/public')) {
        return jsonResponse({ error: 'pricing unavailable' }, 500);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('pricing unavailable')).toBeTruthy());
    expect(screen.queryByText('暂无可展示的模型')).toBeNull();
  });
});
