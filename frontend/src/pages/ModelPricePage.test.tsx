/**
 * ModelPricePage 单测 —— 守卫价格页的判据（2026-12 重标定：后端 CNY / 百万 token）：
 *
 * 1. **价格换算**：后端 raw 已是 CNY 基准（token = CNY/百万；count = CNY/次）。
 *    - CNY 视图恒原值；单位：1M 原样、1K ÷1000（token 才缩放）；
 *    - USD 视图 = CNY ÷ 汇率（`toDisplayPrice` 新语义）；
 *    - **按次价**：与 token 单位无关，切 1K/1M 恒不变；
 *    - 汇率兜底：后端 currencies.CNY=0 时 USD 视图用 7.3 兜底。
 * 2. **price_type 三态**：token 输入/输出/缓存；count 输入价「每次」、输出/缓存 —；
 *    free 输入价列「免费」，输出/缓存更轻同文案（绝不显示 0）。
 * 3. **默认币种 CNY**：无持久化偏好时币种下拉为 CNY；下拉只含 CNY/USD。
 * 4. **管理端行内改价**：admin 看到「编辑价格」/「设为免费」；保存调用
 *    upsertModelPrice（CNY 原值直传）；设为免费传 price_type='free'、价归 0；
 *    非 admin 看不到编辑入口（三列极简表）。
 * 5. **排序 / 持久化 / 提示 / 空态**：沿用既有覆盖。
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
 * 标准打桩数据（CNY / 百万 token 口径）：token ×2 / count / free，
 * 含缓存价与 USD/CNY 汇率、非空 group_ratio。CNY 汇率取 2.5 使 USD 视图可整除。
 */
const PRICING_DATA = {
  models: [
    {
      model_name: 'gpt-4o-mini',
      input_price: 2.5,
      output_price: 10,
      cache_price: 1.25,
      price_type: 'token',
      capabilities: ['tools'],
      context_length: 128000,
    },
    {
      model_name: 'glm-4-plus',
      input_price: 10,
      output_price: 30,
      cache_price: 5,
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

describe('ModelPricePage — 价格换算（CNY/百万 口径）', () => {
  it('纯函数：unitScaleFromMillion 1M=×1、1K=÷1000（方向与旧 unitScale 相反）', () => {
    expect(unitScaleFromMillion('1m')).toBe(1);
    expect(unitScaleFromMillion('1k')).toBeCloseTo(0.001, 12);
  });

  it('纯函数：toDisplayPrice CNY 原值、USD=÷汇率、token 按单位缩放、count 不缩放', () => {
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

  it('纯函数：currencySymbol 区分 JPY（JP¥）与 CNY（¥）', () => {
    expect(currencySymbol('USD')).toBe('$');
    expect(currencySymbol('CNY')).toBe('¥');
    expect(currencySymbol('JPY')).toBe('JP¥');
    expect(currencySymbol('XYZ')).toBe('XYZ ');
  });

  it('纯函数：price_type 归一（未知/缺省按 token）', () => {
    expect(priceTypeOf('token')).toBe('token');
    expect(priceTypeOf('count')).toBe('count');
    expect(priceTypeOf('free')).toBe('free');
    expect(priceTypeOf(undefined)).toBe('token');
    expect(priceTypeOf('')).toBe('token');
  });

  it('默认币种 CNY、单位 1M：token 模型 CNY 原值展示（¥ + 每 1M Token）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    expect((screen.getByRole('combobox', { name: '货币' }) as HTMLSelectElement).value).toBe('CNY');
    const row = rowOf('gpt-4o-mini');
    expect(within(row).getByText('¥2.5')).toBeTruthy();
    expect(within(row).getByText('¥10')).toBeTruthy();
    expect(within(row).getByText('¥1.25')).toBeTruthy();
    expect(within(row).getAllByText('每 1M Token')).toHaveLength(3);
  });

  it('切换 1K：CNY 价 ÷1000，不重新请求接口', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '每 1K' }));

    await waitFor(() => {
      const row = rowOf('gpt-4o-mini');
      expect(within(row).getByText('¥0.0025')).toBeTruthy();
      expect(within(row).getByText('¥0.01')).toBeTruthy();
      expect(within(row).getByText('¥0.00125')).toBeTruthy();
    });
    expect(pricingFetchCount()).toBe(1);
  });

  it('按次价不随单位切换缩放（1M / 1K 恒为 ¥0.5/每次）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-image-1')).toBeTruthy());

    let row = rowOf('gpt-image-1');
    expect(within(row).getByText('¥0.5')).toBeTruthy();
    expect(within(row).getByText('每次')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '每 1K' }));
    await waitFor(() => expect(screen.getAllByText('每 1K Token').length).toBeGreaterThanOrEqual(3));

    row = rowOf('gpt-image-1');
    expect(within(row).getByText('¥0.5')).toBeTruthy();
    expect(within(row).queryByText('¥500')).toBeNull();
    expect(within(row).queryByText('¥0.0005')).toBeNull();
  });

  it('切到 USD：CNY ÷ 汇率（2.5）展示，不重新请求', async () => {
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
    });
    // 按次价只做货币换算：0.5/2.5=0.2
    expect(within(rowOf('gpt-image-1')).getByText('$0.2')).toBeTruthy();
    expect(pricingFetchCount()).toBe(1);
  });

  it('汇率兜底：后端 currencies.CNY=0 时 USD 视图用 7.3（CNY 视图仍原值）', async () => {
    setAdmin();
    stubPricingApi({
      models: [{ model_name: 'm1', input_price: 7.3, output_price: 14.6, price_type: 'token' }],
      currencies: { USD: 1, CNY: 0 },
      group_ratio: {},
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

describe('ModelPricePage — price_type 展示（admin 5+1 列）', () => {
  it('token：输入/输出/缓存三列均展示单价与单位', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const row = rowOf('gpt-4o-mini');
    expect(within(row).getByText('按 Token 计价')).toBeTruthy();
    expect(within(row).getByText('¥2.5')).toBeTruthy();
    expect(within(row).getByText('¥10')).toBeTruthy();
    expect(within(row).getByText('¥1.25')).toBeTruthy();
  });

  it('count：输入价是每次价（标注「每次」），输出/缓存显示 —', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-image-1')).toBeTruthy());

    const row = rowOf('gpt-image-1');
    expect(within(row).getByText('按次')).toBeTruthy();
    expect(within(row).getByText('¥0.5')).toBeTruthy();
    expect(within(row).getByText('每次')).toBeTruthy();
    expect(within(row).getAllByText('—').length).toBeGreaterThanOrEqual(2);
    expect(within(row).queryByText('¥10')).toBeNull();
  });

  it('free：输入价列「免费」，输出/缓存更轻同文案，绝不显示 0', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('free-demo')).toBeTruthy());

    const row = rowOf('free-demo');
    expect(within(row).getAllByText('免费')).toHaveLength(4);
    expect(within(row).getAllByText('免费').map((n) => n.className)).toEqual(
      expect.arrayContaining(['mpg-free', 'mpg-free-soft']),
    );
    expect(within(row).queryByText('¥0')).toBeNull();
  });

  it('筛选：按计价类型过滤（按次只留 count 模型）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.change(screen.getByRole('combobox', { name: '计价类型' }), { target: { value: 'count' } });

    await waitFor(() => {
      expect(screen.getByText('gpt-image-1')).toBeTruthy();
      expect(screen.queryByText('gpt-4o-mini')).toBeNull();
      expect(screen.queryByText('free-demo')).toBeNull();
    });
  });

  it('数据行 6 列均带 data-col 列名（含管理端「操作」列）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const tds = rowOf('gpt-4o-mini').querySelectorAll('td');
    expect(tds).toHaveLength(6);
    expect(tds[0].getAttribute('data-col')).toBe('模型');
    expect(tds[1].getAttribute('data-col')).toBe('计价类型');
    expect(tds[2].getAttribute('data-col')).toBe('输入价');
    expect(tds[3].getAttribute('data-col')).toBe('输出价');
    expect(tds[4].getAttribute('data-col')).toBe('缓存价');
    expect(tds[5].getAttribute('data-col')).toBe('操作');
  });
});

describe('ModelPricePage — 管理端行内改价', () => {
  it('admin 看到「编辑价格」按钮；非 admin 看不到（且为三列极简表）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    expect(screen.getAllByText('编辑价格').length).toBeGreaterThanOrEqual(1);
    cleanup();

    localStorage.clear();
    localStorage.setItem('i18n_lang', 'zh');
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    expect(screen.queryByText('编辑价格')).toBeNull();
    // 用户端三列：表头无「缓存价」「操作」
    expect(screen.queryByText('缓存价')).toBeNull();
    expect(screen.queryByText('操作')).toBeNull();
  });

  it('保存：CNY 原值直传 upsertModelPrice（input 改 3，其余沿用原值）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.click(within(rowOf('gpt-4o-mini')).getByText('编辑价格'));
    await waitFor(() => expect(screen.getByLabelText('输入价格（元 / 百万 Token）')).toBeTruthy());

    fireEvent.change(screen.getByLabelText('输入价格（元 / 百万 Token）'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(lastPriceUpsertBody()).toBeTruthy());
    expect(lastPriceUpsertBody()).toMatchObject({
      model: 'gpt-4o-mini',
      input_price: 3,
      output_price: 10,
      cache_price: 1.25,
      price_type: 'token',
    });
  });

  it('设为免费：传 price_type=free、input/output 归 0', async () => {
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
    // invalidate 触发一次重新拉取
    await waitFor(() => expect(pricingFetchCount()).toBeGreaterThan(before));
  });
});

describe('ModelPricePage — 排序与可达性', () => {
  it('混合计价视图：价格列 aria-sort=none、按钮禁用，点击不排序', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const inputTh = screen.getByRole('columnheader', { name: /输入价/ });
    expect(inputTh.getAttribute('aria-sort')).toBe('none');
    const inputBtn = screen.getByRole('button', { name: /输入价/ });
    expect(inputBtn.getAttribute('aria-disabled')).toBe('true');
    expect(inputBtn.getAttribute('title')).toBe('混合计价类型下不按价格排序，请先筛选计价类型');

    const before = modelOrder();
    expect(before).toEqual(['free-demo', 'glm-4-plus', 'gpt-4o-mini', 'gpt-image-1']);
    fireEvent.click(inputBtn);
    expect(modelOrder()).toEqual(before);
  });

  it('筛选单一计价类型后：默认输入价升序、首击输出价升序、再击降序', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.change(screen.getByRole('combobox', { name: '计价类型' }), { target: { value: 'token' } });

    // 2.5（gpt-4o-mini）< 10（glm-4-plus）
    await waitFor(() => expect(modelOrder()).toEqual(['gpt-4o-mini', 'glm-4-plus']));
    expect(screen.getByRole('columnheader', { name: /输入价/ }).getAttribute('aria-sort')).toBe('ascending');

    fireEvent.click(screen.getByRole('button', { name: /输出价/ }));
    await waitFor(() => {
      expect(modelOrder()).toEqual(['gpt-4o-mini', 'glm-4-plus']);
      expect(screen.getByRole('columnheader', { name: /输出价/ }).getAttribute('aria-sort')).toBe('ascending');
    });

    fireEvent.click(screen.getByRole('button', { name: /输出价/ }));
    await waitFor(() => {
      expect(modelOrder()).toEqual(['glm-4-plus', 'gpt-4o-mini']);
      expect(screen.getByRole('columnheader', { name: /输出价/ }).getAttribute('aria-sort')).toBe('descending');
    });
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
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('c-cheap')).toBeTruthy());

    expect(modelOrder()).toEqual(['c-cheap', 'a-token', 'b-null']);
  });

  it('点击模型名展开详情行：展示上下文长度与能力标签', async () => {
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
    expect(within(row).getAllByText('每 1K Token')).toHaveLength(3);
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

describe('ModelPricePage — 提示、图例与空态', () => {
  it('group_ratio 非空时显示基准价结算说明', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    expect(screen.getByText('表价为基准价；实际账单按您所在用户组倍率结算')).toBeTruthy();
  });

  it('group_ratio 为空时不显示基准价说明', async () => {
    setAdmin();
    stubPricingApi({ models: PRICING_DATA.models, currencies: { USD: 1, CNY: 2.5 }, group_ratio: {} });
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    expect(screen.queryByText('表价为基准价；实际账单按您所在用户组倍率结算')).toBeNull();
  });

  it('admin 图例三态齐（token/按次/免费 + 各自口径说明）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    expect(screen.getAllByText('按 Token 计价').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('按次').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('免费').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('按 Token 用量计费')).toBeTruthy();
    expect(screen.getByText('每次调用固定价')).toBeTruthy();
    expect(screen.getByText('不产生费用')).toBeTruthy();
  });

  it('空态：后端清单为空 → 暂无可展示的模型（无清除按钮）', async () => {
    setAdmin();
    stubPricingApi({ models: [], currencies: { USD: 1, CNY: 2.5 }, group_ratio: {} });
    renderPage();
    await waitFor(() => expect(screen.getByText('暂无可展示的模型')).toBeTruthy());
    expect(screen.queryByRole('button', { name: '清除搜索与筛选' })).toBeNull();
  });

  it('搜索无命中：无匹配结果 + 清除引导', async () => {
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
