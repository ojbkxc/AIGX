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
 *    区分账户按量和按次（缺省按量）。
 * 4. **筛选栏**：搜索 / 计价类型分段 / 有缓存价分段 / 货币 / 单位 / 排序；
 *    混合计价视图下价格排序禁用并退化为模型名升序。
 * 5. **管理端行内改价**：保存 CNY 原值直传（含 count_price，空 = null）；
 *    设为免费；非 admin 三列极简表、无编辑入口。
 * 6. **客户可见性**（2026-12）：非管理员前端防御过滤 priced=false / listed=false；
 *    管理员默认客户视图 + 「显示未定价 / 已下架」开关；计数与空态归因；
 *    保存 / 上下架 / 设为免费都必须回传 official_*（否则后端整条 upsert 会清空官方价）。
 * 7. **embedded**：Keys 价格 tab 复用本页时隐藏自身 PageHeader。
 *
 * 接口按 request 层真实路径打桩（GET `/api/pricing/public`，POST `/api/models/price`）。
 * 语言钉死 zh。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react';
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
  normalizeGroupRatio,
  applyGroupRatio,
  isDelisted,
  officialDealOf,
  isZeroTokenPrice,
  isUnpriced,
  isCustomerVisible,
} from './ModelPricePage';
import { i18nReady } from '../i18n';

/** 每个用例独立 QueryClient（retry=false 让失败即时可见） */
function renderPage(props: { embedded?: boolean; modelPreset?: string } = {}): ReturnType<typeof render> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ModelPricePage {...props} />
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

/** 管理端「显示未定价 / 已下架」开关（默认关 = 客户视图）。 */
function showAllSwitch(): HTMLElement {
  return screen.getByRole('switch', { name: '显示未定价 / 已下架' });
}

/**
 * 打开管理端全集视图：管理员默认是客户视图（3 列、无行内操作），
 * 需要编辑价格 / 上下架 / 看到未定价与已下架行的用例先调它。
 */
async function enableShowAll(): Promise<void> {
  fireEvent.click(await screen.findByRole('switch', { name: '显示未定价 / 已下架' }));
  await waitFor(() => expect(showAllSwitch().getAttribute('aria-checked')).toBe('true'));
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
      official_input_price: 25,
      official_output_price: 100,
      official_cache_price: 12.5,
      listed: true,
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
  user_group_ratio: 1,
  user_group: 'default',
  user_billing_mode: 'token',
};

let fetchMock: ReturnType<typeof vi.fn>;

function stubPricingApi(data: unknown = PRICING_DATA, catalog: unknown[] = [], conflicts: unknown[] = []): void {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const target = String(url);
    const method = init?.method ?? 'GET';
    if (target.includes('/api/models/price')) {
      return jsonResponse({ success: true, data: {} });
    }
    if (target.includes('/api/pricing/public')) {
      return jsonResponse({ success: true, data });
    }
    if (target.includes('/api/pricing/conflicts') && method === 'GET') {
      return jsonResponse({ success: true, data: { conflicts } });
    }
    if (target.includes('/api/pricing/') && method === 'DELETE') {
      return jsonResponse({ success: true, data: null });
    }
    // 管理员定价目录（悬空定价差集数据源）
    if (target.includes('/api/pricing')) {
      return jsonResponse({ success: true, data: catalog });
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

function showPricingFilters(): void {
  const toggle = screen.getByRole('button', { name: '筛选' });
  if (toggle.getAttribute('aria-expanded') === 'false') fireEvent.click(toggle);
}

/** 计价类型分段控件（role=group aria-label=计价类型）。 */
function priceTypeGroup(): HTMLElement {
  return screen.getByRole('group', { name: '计价类型' });
}

/** 缓存价分段控件（role=group aria-label=缓存价筛选）。 */
function cacheGroup(): HTMLElement {
  showPricingFilters();
  return screen.getByRole('group', { name: '缓存价筛选' });
}

beforeEach(async () => {
  await i18nReady;
  localStorage.clear();
  sessionStorage.setItem('mpg:view', 'table');
  localStorage.setItem('mpg:display', JSON.stringify({ currency: 'CNY', unit: '1m' }));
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

  it('countPriceOf：effective_count_price 优先；count_price 次之；绝不回退 input_price', () => {
    // effective 优先
    expect(
      countPriceOf({ model_name: 'a', count_price: 0.4, effective_count_price: 0.6 } as never),
    ).toBe(0.6);
    // 回退 count_price
    expect(countPriceOf({ model_name: 'a', count_price: 0.4, input_price: 2.5 })).toBe(0.4);
    // count 型无 count_price → null（不再回退 input_price）
    expect(countPriceOf({ model_name: 'a', input_price: 0.5, price_type: 'count' })).toBeNull();
    // effective 为 null → 回退 count_price（若也没有则 null）
    expect(
      countPriceOf({ model_name: 'a', count_price: 0.9, effective_count_price: null } as never),
    ).toBe(0.9);
    expect(
      countPriceOf({ model_name: 'a', input_price: 0.5, price_type: 'count', effective_count_price: null } as never),
    ).toBeNull();
    // token 未配 → null
    expect(countPriceOf({ model_name: 'a', input_price: 2.5, price_type: 'token' })).toBeNull();
    expect(countPriceOf({ model_name: 'a', price_type: 'free' })).toBeNull();
  });

  it('normalizeGroupRatio / applyGroupRatio：缺省降级 1.0，实付 = 基准 × 倍率', () => {
    expect(normalizeGroupRatio(undefined)).toBe(1);
    expect(normalizeGroupRatio(null)).toBe(1);
    expect(normalizeGroupRatio(NaN)).toBe(1);
    expect(normalizeGroupRatio(-1)).toBe(1);
    expect(normalizeGroupRatio(0)).toBe(0);
    expect(normalizeGroupRatio(1.5)).toBe(1.5);
    expect(applyGroupRatio(10, 2)).toBe(20);
    expect(applyGroupRatio(10, 1)).toBe(10);
    expect(applyGroupRatio(null, 2)).toBeNull();
  });

  it('isDelisted：仅 listed===false 视为下架；缺省/true 视为上架', () => {
    expect(isDelisted({ model_name: 'a', listed: false })).toBe(true);
    expect(isDelisted({ model_name: 'a', listed: true })).toBe(false);
    expect(isDelisted({ model_name: 'a' })).toBe(false);
  });

  it('isUnpriced：priced===false 即未定价；缺省按无价回退判据', () => {
    expect(isUnpriced({ model_name: 'a', priced: false })).toBe(true);
    expect(isUnpriced({ model_name: 'a', priced: true, input_price: 2 })).toBe(false);
    // 无 price_type 且价格全空 → 未定价
    expect(isUnpriced({ model_name: 'a' })).toBe(true);
    expect(isUnpriced({ model_name: 'a', price_type: 'token', input_price: 2 })).toBe(false);
  });

  it('isCustomerVisible：有价且上架才可见；未定价/已下架均不可见', () => {
    expect(isCustomerVisible({ model_name: 'a', priced: true, listed: true, input_price: 2 })).toBe(true);
    expect(isCustomerVisible({ model_name: 'a', priced: false, listed: true })).toBe(false);
    expect(isCustomerVisible({ model_name: 'a', priced: true, listed: false, input_price: 2 })).toBe(false);
    // 旧后端缺 priced/listed：按兼容判据视为可见（不误伤客户）
    expect(isCustomerVisible({ model_name: 'a', price_type: 'token', input_price: 2 })).toBe(true);
    expect(isCustomerVisible({ model_name: 'a', price_type: 'free', input_price: 0 })).toBe(true);
    // 无价无类型（旧后端）→ 未定价 → 不可见（防御）
    expect(isCustomerVisible({ model_name: 'a' })).toBe(false);
  });

  it('officialDealOf：任意有效折扣都返回（≈1 折保留醒目档）；免费/count/无官方价不显示', () => {
    // 输入 2.5 / 官方 25 = 0.1 → 1 折
    expect(officialDealOf({ model_name: 'a', input_price: 2.5, official_input_price: 25 })).toEqual({
      ratio: 0.1,
      label: '1 折',
    });
    // 输出命中：10 / 100 = 0.1
    expect(
      officialDealOf({ model_name: 'a', input_price: 5, output_price: 10, official_output_price: 100 }),
    ).toEqual({ ratio: 0.1, label: '1 折' });
    // 容差内（0.104）仍算 1 折
    expect(officialDealOf({ model_name: 'a', input_price: 2.6, official_input_price: 25 })).not.toBeNull();
    // 超出 1 折容差（0.12）→ 泛化为「约 1.2 折」，不再隐藏
    expect(officialDealOf({ model_name: 'a', input_price: 3, official_input_price: 25 })).toEqual({
      ratio: 0.12,
      label: '1.2 折',
    });
    // 8 折 / 9.5 折也显示
    expect(officialDealOf({ model_name: 'a', input_price: 8, official_input_price: 10 })).toEqual({
      ratio: 0.8,
      label: '8 折',
    });
    expect(
      officialDealOf({ model_name: 'a', input_price: 9.5, official_input_price: 10 })?.label,
    ).toBe('9.5 折');
    // 不低于官方价（ratio ≥ 1）→ 无折扣
    expect(officialDealOf({ model_name: 'a', input_price: 12, official_input_price: 10 })).toBeNull();
    expect(officialDealOf({ model_name: 'a', input_price: 10, official_input_price: 10 })).toBeNull();
    // 0 价（免费）不是折扣
    expect(officialDealOf({ model_name: 'a', input_price: 0, official_input_price: 10 })).toBeNull();
    // 无官方价 → null
    expect(officialDealOf({ model_name: 'a', input_price: 2.5 })).toBeNull();
    // 免费模型恒不显示（即便价格碰巧命中）
    expect(
      officialDealOf({ model_name: 'a', price_type: 'free', input_price: 2.5, official_input_price: 25 }),
    ).toBeNull();
    // count 型不显示（官方价单位是每百万，量纲不同）
    expect(
      officialDealOf({ model_name: 'a', price_type: 'count', input_price: 2.5, official_input_price: 25 }),
    ).toBeNull();
  });

  it('officialDealOf：折扣按实付价（基准 × 模型倍率 × 本组倍率）计算', () => {
    // 基准 5 / 官方 10 = 5 折；模型倍率 2 → 实付 10 = 原价，不显示折扣
    expect(
      officialDealOf({ model_name: 'a', input_price: 5, official_input_price: 10, model_ratio: 2 }),
    ).toBeNull();
    // 基准 5 / 官方 10 = 5 折；本组倍率 0.5 → 实付 2.5 = 2.5 折
    expect(
      officialDealOf({ model_name: 'a', input_price: 5, official_input_price: 10 }, 0.5),
    ).toEqual({ ratio: 0.25, label: '2.5 折' });
    // 英文界面：10% of the official price 的数值表述（不出现「折」）
    expect(
      officialDealOf({ model_name: 'a', input_price: 1, official_input_price: 10 }, 1, 'en')
        ?.label,
    ).toBe('10%');
  });

  it('isZeroTokenPrice：token 全 0 且无缓存/正按次价 → 免费；双计价例外', () => {
    expect(isZeroTokenPrice({ model_name: 'a', price_type: 'token', input_price: 0, output_price: 0 })).toBe(true);
    expect(
      isZeroTokenPrice({ model_name: 'a', price_type: 'token', input_price: 0, output_price: 0, cache_price: 1 }),
    ).toBe(false);
    expect(
      isZeroTokenPrice({ model_name: 'a', price_type: 'token', input_price: 0, output_price: 0, count_price: 0.5 }),
    ).toBe(false);
    expect(isZeroTokenPrice({ model_name: 'a', price_type: 'free' })).toBe(false);
    expect(isZeroTokenPrice({ model_name: 'a', price_type: 'token' })).toBe(false);
    expect(isZeroTokenPrice({ model_name: 'a', price_type: 'token', input_price: 0, output_price: null })).toBe(false);
    expect(isZeroTokenPrice({ model_name: 'a', price_type: 'token', input_price: 1, output_price: 0 })).toBe(false);
  });
});

describe('pricingUnits — 展示格式', () => {
  it('formatPriceNumber：极小非零值不显示成 0（科学计数保留量级）', async () => {
    const { formatPriceNumber } = await import('../lib/pricingUnits');
    // 常规值
    expect(formatPriceNumber(2.5)).toBe('2.5');
    expect(formatPriceNumber(1000)).toBe('1000');
    expect(formatPriceNumber(0)).toBe('0');
    expect(formatPriceNumber(null)).toBe('—');
    // 1K 视图下极小价（|v| < 5e-13）12 位小数会舍成 0 —— 必须保留量级、绝不显示 0
    expect(formatPriceNumber(4e-13)).not.toBe('0');
    expect(formatPriceNumber(4e-13)).toContain('e-13');
    expect(formatPriceNumber(1e-13)).not.toBe('0');
  });
});

describe('ModelPricePage — 价格换算与展示', () => {
  it('保存的 CNY / 1M：按量价三行（输入/输出/缓存）+ 表头单位', async () => {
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

  it('按量价固定为每百万 Token：无 1K 单位切换，价格不被 ÷1000', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    // 单位切换已移除（按量价统一「元 / 百万 Token」）
    expect(screen.queryByRole('button', { name: '每 1K' })).toBeNull();
    expect(screen.queryByRole('button', { name: '每 1M' })).toBeNull();
    expect(screen.getByRole('columnheader', { name: '按量价（¥/百万 Token）' })).toBeTruthy();
    const row = rowOf('gpt-4o-mini');
    expect(within(row).getByText('¥2.5')).toBeTruthy();
    expect(within(row).getByText('¥10')).toBeTruthy();
    expect(within(row).getByText('¥1.25')).toBeTruthy();
    // 绝不出现 ÷1000 后的值
    expect(within(row).queryByText('¥0.0025')).toBeNull();
    expect(pricingFetchCount()).toBe(1);
  });

  it('按次价恒为 ¥/次，不随按量单位变化', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const row = rowOf('gpt-4o-mini');
    expect(within(row).getByText('¥0.4')).toBeTruthy();
    expect(within(row).queryByText('¥400')).toBeNull();
    expect(within(row).queryByText('¥0.0004')).toBeNull();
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
    expect(pricingFetchCount()).toBe(1);
  });

  it('汇率兜底：后端 currencies.CNY=0 时 USD 视图用 7.3（CNY 视图仍原值）', async () => {
    setAdmin();
    stubPricingApi({
      models: [{ model_name: 'm1', input_price: 7.3, output_price: 14.6, price_type: 'token' }],
      currencies: { USD: 1, CNY: 0 },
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
    expect(opts).toEqual(['USD', 'CNY']);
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

  it('count 型 + 按量套餐：两种每次价只出现在按次列，并标出套餐', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-image-1')).toBeTruthy());

    const row = rowOf('gpt-image-1');
    const [, volume, count] = within(row).getAllByRole('cell');
    expect(within(volume).getByText('不适用')).toBeTruthy();
    expect(within(volume).queryByText('¥0.5')).toBeNull();
    expect(within(count).getByText('¥0.5')).toBeTruthy();
    expect(within(count).getByText('按量套餐每次价')).toBeTruthy();
    expect(within(count).getByText('按次套餐参考')).toBeTruthy();
    expect(within(count).getByTitle('未配置按次价：按次套餐按全局固定额度扣费')).toBeTruthy();
  });

  it('count 型 + 按次套餐：按量价不适用，按次价只显示当前套餐价格', async () => {
    setAdmin();
    stubPricingApi({ ...PRICING_DATA, user_billing_mode: 'count' });
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-image-1')).toBeTruthy());

    const row = rowOf('gpt-image-1');
    expect(within(row).getByText('不适用')).toBeTruthy();
    expect(within(row).getByText('按固定额度')).toBeTruthy();
    // token 用户口径的每次价不显示
    expect(within(row).queryByText('¥0.5')).toBeNull();
  });

  it('token 型未配按次价 + 按次套餐：按次价列「按固定额度」（实际扣全局固定额度，PP-02 反向缺口）', async () => {
    setAdmin();
    stubPricingApi({ ...PRICING_DATA, user_billing_mode: 'count' });
    renderPage();
    await waitFor(() => expect(screen.getByText('glm-4-plus')).toBeTruthy());

    const row = rowOf('glm-4-plus');
    expect(within(row).getByText('按固定额度')).toBeTruthy();
    expect(
      within(row).getByTitle('未配置按次价：按次套餐按全局固定额度扣费'),
    ).toBeTruthy();
  });

  it('未配置价格不标免费，按量为零也不宣称按次套餐免费', async () => {
    setAdmin();
    stubPricingApi({
      ...PRICING_DATA,
      user_billing_mode: 'count',
      models: [
        { model_name: 'partial-rate', price_type: 'token', priced: true, input_price: 0, output_price: null },
        { model_name: 'zero-rate', price_type: 'token', input_price: 0, output_price: 0 },
      ],
    });
    renderPage();
    await screen.findByText('partial-rate');
    const partial = rowOf('partial-rate');
    const zero = rowOf('zero-rate');
    expect(within(partial).getByText('未配置')).toBeTruthy();
    expect(partial.querySelector('.mpg-free-badge')).toBeNull();
    expect(within(zero).getByText('按量免费')).toBeTruthy();
    expect(within(zero).getByText('按固定额度')).toBeTruthy();
    expect(zero.querySelector('.mpg-free-badge')).toBeNull();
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

  it('cache_price=0：与「有缓存价」筛选同口径，单元格显示「—」而非 ¥0', async () => {
    setAdmin();
    stubPricingApi({
      models: [
        { model_name: 'zero-cache', input_price: 2, output_price: 4, cache_price: 0, price_type: 'token' },
      ],
      currencies: { USD: 1, CNY: 2.5 },
      user_group_ratio: 1,
      user_group: 'default',
      user_billing_mode: 'token',
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('zero-cache')).toBeTruthy());

    const row = rowOf('zero-cache');
    // 缓存行 hover 提示未配置，且不显示 ¥0
    expect(within(row).getByTitle('未配置缓存价')).toBeTruthy();
    expect(within(row).queryByText('¥0')).toBeNull();
  });
});

describe('ModelPricePage — 计费方式横幅（user_billing_mode）', () => {
  it('token（缺省）：解释按 Token 或每次价扣费', async () => {
    setAdmin();
    stubPricingApi({ ...PRICING_DATA, user_billing_mode: undefined });
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const banner = screen.getByRole('status');
    expect(within(banner).getByText('按量计费')).toBeTruthy();
    expect(within(banner).getByText('按量模型按 Token 扣费，按次模型按每次价扣费。')).toBeTruthy();
  });

  it('count：解释按每次价或固定额度扣费', async () => {
    setAdmin();
    stubPricingApi({ ...PRICING_DATA, user_billing_mode: 'count' });
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const banner = screen.getByRole('status');
    expect(within(banner).getByText('按次计费')).toBeTruthy();
    expect(within(banner).getByText('按每次价扣费。未定每次价时，按固定额度扣费。')).toBeTruthy();
  });
});

describe('ModelPricePage — 筛选栏', () => {
  for (const billingMode of ['token', 'count'] as const) {
    it(`免费筛选跟随当前套餐：${billingMode}`, async () => {
      stubPricingApi({
        ...PRICING_DATA,
        user_billing_mode: billingMode,
        models: [
          { model_name: 'explicit-free', price_type: 'free', input_price: 0, output_price: 0 },
          { model_name: 'zero-token', price_type: 'token', input_price: 0, output_price: 0 },
          { model_name: 'dual-paid', price_type: 'token', input_price: 0, output_price: 0, count_price: 0.2 },
          { model_name: 'missing-price', price_type: 'token', priced: false, input_price: 0, output_price: 0 },
        ],
      });
      renderPage();
      await screen.findByText('dual-paid');
      expect(rowOf('zero-token').querySelector('.mpg-free-badge') !== null).toBe(billingMode === 'token');
      fireEvent.click(within(priceTypeGroup()).getByRole('button', { name: /^免费$/ }));
      expect(screen.getByText('explicit-free')).toBeTruthy();
      expect(Boolean(screen.queryByText('zero-token'))).toBe(billingMode === 'token');
      expect(screen.queryByText('dual-paid')).toBeNull();
      expect(screen.queryByText('missing-price')).toBeNull();
    });
  }

  it('计价类型分段：按次只留 count 模型', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const advanced = screen.getByRole('button', { name: '筛选' });
    expect(advanced.getAttribute('aria-expanded')).toBe('false');
    expect(advanced.getAttribute('aria-describedby')).toBeNull();
    fireEvent.click(within(priceTypeGroup()).getByRole('button', { name: '按次' }));
    expect(advanced.getAttribute('aria-expanded')).toBe('false');
    expect(advanced.getAttribute('aria-describedby')).toBeNull();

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

    fireEvent.click(within(cacheGroup()).getByRole('button', { name: '有缓存价' }));

    await waitFor(() => {
      expect(screen.getByText('gpt-4o-mini')).toBeTruthy();
      expect(screen.queryByText('glm-4-plus')).toBeNull();
      expect(screen.queryByText('gpt-image-1')).toBeNull();
      expect(screen.queryByText('free-demo')).toBeNull();
    });
  });

  it('清除搜索保留计价筛选和币种，焦点回到搜索框', async () => {
    stubPricingApi();
    renderPage();
    await screen.findByText('gpt-image-1');
    fireEvent.click(within(priceTypeGroup()).getByRole('button', { name: '按次' }));
    const currency = screen.getByRole<HTMLSelectElement>('combobox', { name: '货币' });
    fireEvent.change(currency, { target: { value: 'USD' } });
    const search = screen.getByRole<HTMLInputElement>('textbox', { name: '搜索模型' });
    fireEvent.change(search, { target: { value: 'nonexistent' } });
    await screen.findByText('无匹配结果');
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
    await screen.findByText('gpt-image-1');
    expect(screen.queryByText('gpt-4o-mini')).toBeNull();
    expect(search.value).toBe('');
    expect(document.activeElement).toBe(search);
    expect(currency.value).toBe('USD');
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
    stubPricingApi({ models: [], currencies: { USD: 1, CNY: 2.5 }, user_billing_mode: 'token' });
    renderPage();
    await waitFor(() => expect(screen.getByText('暂无可展示的模型')).toBeTruthy());
    expect(screen.queryByRole('button', { name: '清除搜索与筛选' })).toBeNull();
  });
});

describe('ModelPricePage — 排序', () => {
  it('按实付价排序，与页面展示的倍率后价格一致，免费始终置顶', async () => {
    setAdmin();
    stubPricingApi({
      models: [
        { model_name: 'base-low', input_price: 1, output_price: 2, model_ratio: 5, price_type: 'token' },
        { model_name: 'pay-low', input_price: 4, output_price: 8, model_ratio: 0.5, price_type: 'token' },
        { model_name: 'zero', input_price: 0, output_price: 0, price_type: 'token' },
      ],
      currencies: { USD: 1, CNY: 2.5 },
      user_billing_mode: 'token',
    });
    renderPage();
    await screen.findByText('base-low');
    expect(modelOrder()).toEqual(['zero', 'pay-low', 'base-low']);
    showPricingFilters();
    const sort = screen.getByRole('combobox', { name: '排序' });
    fireEvent.change(sort, { target: { value: 'output-desc' } });
    expect(modelOrder()).toEqual(['zero', 'base-low', 'pay-low']);
    fireEvent.change(screen.getByRole('combobox', { name: '货币' }), { target: { value: 'USD' } });
    expect(modelOrder()).toEqual(['zero', 'base-low', 'pay-low']);
  });

  it('混合计价视图：价格排序档位禁用，实际按模型名升序', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    showPricingFilters();
    const sortSelect = screen.getByRole('combobox', { name: '排序' }) as HTMLSelectElement;
    expect(sortSelect.value).toBe('model');
    const inputAsc = Array.from(sortSelect.options).find((o) => o.value === 'input-asc');
    const outputDesc = Array.from(sortSelect.options).find((o) => o.value === 'output-desc');
    expect(inputAsc?.disabled).toBe(true);
    expect(outputDesc?.disabled).toBe(true);

    expect(modelOrder()).toEqual(['free-demo', 'glm-4-plus', 'gpt-4o-mini', 'gpt-image-1']);
  });

  it('按次模型也不提供输入/输出排序，混合对比提示分开看单位', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await screen.findByText('gpt-image-1');

    fireEvent.click(within(priceTypeGroup()).getByRole('button', { name: '按次' }));
    showPricingFilters();
    const select = screen.getByRole('combobox', { name: '排序' }) as HTMLSelectElement;
    expect(select.value).toBe('model');
    expect(Array.from(select.options).find((option) => option.value === 'input-asc')?.disabled).toBe(true);
    fireEvent.click(within(priceTypeGroup()).getByRole('button', { name: '全部' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '对比 gpt-image-1' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '对比 gpt-4o-mini' }));
    fireEvent.click(screen.getByRole('button', { name: /对比已选/ }));
    expect(screen.getByText('按量价和按次价单位不同，请在同一列内对比。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '对比试算' })).toBeNull();
    expect(modelOrder()).toEqual(['gpt-4o-mini', 'gpt-image-1']);
    expect(screen.getByRole('combobox', { name: '货币' })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: '搜索模型' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /返回列表/ }));
    expect(screen.getByRole('button', { name: '筛选' }).getAttribute('aria-expanded')).toBe('true');
  });

  it('筛选单一计价类型后：默认输入价升序；可切输出价降序 / 模型名', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.click(within(priceTypeGroup()).getByRole('button', { name: '按量' }));

    // 2.5（gpt-4o-mini）< 10（glm-4-plus）
    await waitFor(() => expect(modelOrder()).toEqual(['gpt-4o-mini', 'glm-4-plus']));
    showPricingFilters();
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
    await enableShowAll();

    expect(screen.getAllByText('编辑价格').length).toBeGreaterThanOrEqual(1);
    const tds = rowOf('gpt-4o-mini').querySelectorAll('td');
    expect(tds).toHaveLength(5);
    expect(tds[0].getAttribute('data-col')).toBe('模型');
    expect(tds[1].getAttribute('data-col')).toBe('计价类型');
    expect(tds[2].getAttribute('data-col')).toBe('按量价（¥/百万 Token）');
    expect(tds[3].getAttribute('data-col')).toBe('按次价（¥/次）');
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
    expect(tds[1].getAttribute('data-col')).toBe('按量价（¥/百万 Token）');
    expect(tds[2].getAttribute('data-col')).toBe('按次价（¥/次）');
    // 用户端也能直接看到缓存价（不再藏进详情）
    expect(within(rowOf('gpt-4o-mini')).getByText('¥1.25')).toBeTruthy();
  });

  it('保存：CNY 原值直传（input 改 3、按次价改 0.8）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    await enableShowAll();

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
      // 官方价必须随保存回传（否则后端整条 upsert 会把它清空、1 折徽标消失）
      official_input_price: 25,
      official_output_price: 100,
      official_cache_price: 12.5,
    });
  });

  it('清空按次价 → 传 count_price: null（可空语义）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    await enableShowAll();

    fireEvent.click(within(rowOf('gpt-4o-mini')).getByText('编辑价格'));
    await waitFor(() => expect(screen.getByLabelText('按次价（元 / 次，可空）')).toBeTruthy());

    fireEvent.change(screen.getByLabelText('按次价（元 / 次，可空）'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(lastPriceUpsertBody()).toBeTruthy());
    expect(lastPriceUpsertBody()).toMatchObject({ model: 'gpt-4o-mini', count_price: null });
  });

  it('设为免费：需二次确认，确认后传 price_type=free、input/output 归 0、显式清空缓存/按次价', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    await enableShowAll();

    fireEvent.click(within(rowOf('gpt-4o-mini')).getByText('编辑价格'));
    await waitFor(() => expect(screen.getByText('设为免费')).toBeTruthy());

    // 点击「设为免费」不立即提交，先弹确认框
    fireEvent.click(screen.getByText('设为免费'));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    expect(screen.getByText('确认设为免费？')).toBeTruthy();
    expect(lastPriceUpsertBody()).toBeUndefined();

    // 确认后才提交
    fireEvent.click(screen.getByRole('button', { name: '确认设为免费' }));
    await waitFor(() => expect(lastPriceUpsertBody()).toBeTruthy());
    expect(lastPriceUpsertBody()).toMatchObject({
      model: 'gpt-4o-mini',
      input_price: 0,
      output_price: 0,
      price_type: 'free',
      cache_price: null,
      count_price: null,
      // 官方价同样必须回传（设为免费不改变官方基准价）
      official_input_price: 25,
      official_output_price: 100,
      official_cache_price: 12.5,
    });
  });

  it('设为免费弹窗取消：不提交任何请求', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    await enableShowAll();

    fireEvent.click(within(rowOf('gpt-4o-mini')).getByText('编辑价格'));
    await waitFor(() => expect(screen.getByText('设为免费')).toBeTruthy());
    fireEvent.click(screen.getByText('设为免费'));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());

    // 弹窗底部「取消」
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(lastPriceUpsertBody()).toBeUndefined();
  });

  it('编辑区切 free 后保存：输入框隐藏但仍强制 input=0（不吃残留 editInput）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    await enableShowAll();

    fireEvent.click(within(rowOf('gpt-4o-mini')).getByText('编辑价格'));
    await waitFor(() => expect(screen.getByLabelText('输入价格（元 / 百万 Token）')).toBeTruthy());

    // 先改输入价为 3，再把计价方式切成 free（输入框消失）
    fireEvent.change(screen.getByLabelText('输入价格（元 / 百万 Token）'), {
      target: { value: '3' },
    });
    fireEvent.change(screen.getByLabelText('计价方式'), { target: { value: 'free' } });
    await waitFor(() =>
      expect(screen.queryByLabelText('输入价格（元 / 百万 Token）')).toBeNull(),
    );

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(lastPriceUpsertBody()).toBeTruthy());
    expect(lastPriceUpsertBody()).toMatchObject({
      model: 'gpt-4o-mini',
      input_price: 0,
      output_price: 0,
      price_type: 'free',
      official_input_price: 25,
    });
  });

  it('保存中禁止切行：保存期间点其它行「编辑价格」不打开新编辑器', async () => {
    setAdmin();
    // 让保存请求挂起，观察保存中的交互
    let resolvePost: (v: Response) => void = () => {};
    const pending = new Promise<Response>((r) => {
      resolvePost = r;
    });
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/api/models/price')) return pending;
      if (String(url).includes('/api/pricing/public')) {
        return jsonResponse({ success: true, data: PRICING_DATA });
      }
      if (String(url).includes('/api/pricing')) {
        return jsonResponse({ success: true, data: [] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    await enableShowAll();

    fireEvent.click(within(rowOf('gpt-4o-mini')).getByText('编辑价格'));
    await waitFor(() => expect(screen.getByLabelText('输入价格（元 / 百万 Token）')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    // 保存中：其它行的「编辑价格」按钮被禁用
    await waitFor(() => {
      const editBtns = screen.getAllByText('编辑价格');
      // 至少有一个（非当前编辑行的）按钮 disabled
      expect(editBtns.some((b) => (b.closest('button') as HTMLButtonElement).disabled)).toBe(true);
    });
    // 收尾：放行保存请求，避免悬挂
    resolvePost(jsonResponse({ success: true, data: {} }));
    await waitFor(() => expect(screen.getByText('价格已保存')).toBeTruthy());
  });

  it('保存成功后提示「价格已保存」并 invalidate 重新拉取公开定价', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    await enableShowAll();
    const before = pricingFetchCount();

    fireEvent.click(within(rowOf('gpt-4o-mini')).getByText('编辑价格'));
    await waitFor(() => expect(screen.getByLabelText('输入价格（元 / 百万 Token）')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(screen.getByText('价格已保存')).toBeTruthy());
    await waitFor(() => expect(pricingFetchCount()).toBeGreaterThan(before));
  });
});

describe('ModelPricePage — 官方价徽标 / 免费置顶 / 上下架', () => {
  it('命中官方价 1 折：模型行显示「官方价 1 折」醒目徽标', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const row = rowOf('gpt-4o-mini');
    const badge = within(row).getByText('官方价 1 折');
    expect(badge).toBeTruthy();
    expect(badge.className).toContain('mpg-official-badge');
    // 无官方价的模型不显示徽标
    expect(within(rowOf('glm-4-plus')).queryByText(/官方价/)).toBeNull();
  });

  it('免费模型：即使价格命中折扣也不显示官方价徽标', async () => {
    setAdmin();
    stubPricingApi({
      models: [
        {
          model_name: 'free-hit',
          input_price: 2.5,
          output_price: 0,
          price_type: 'free',
          official_input_price: 25,
        },
      ],
      currencies: { USD: 1, CNY: 2.5 },
      user_billing_mode: 'token',
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('free-hit')).toBeTruthy());
    expect(within(rowOf('free-hit')).queryByText(/官方价/)).toBeNull();
  });

  it('免费模型默认置顶（混合计价视图按模型名排序时仍排第一）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    // 默认混合视图退化为模型名升序；free-demo 排首位
    expect(modelOrder()[0]).toBe('free-demo');
  });

  it('管理员每行有「下架」按钮；点击后 POST listed:false', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    await enableShowAll();

    const row = rowOf('gpt-4o-mini');
    const btn = within(row).getByRole('button', { name: '下架' });
    fireEvent.click(btn);

    await waitFor(() => expect(lastPriceUpsertBody()).toBeTruthy());
    expect(lastPriceUpsertBody()).toMatchObject({
      model: 'gpt-4o-mini',
      listed: false,
      input_price: 2.5,
      output_price: 10,
      price_type: 'token',
      // 上下架同样回传官方价，避免整条 upsert 清空 official_*
      official_input_price: 25,
      official_output_price: 100,
      official_cache_price: 12.5,
    });
  });

  it('已下架行（listed=false）：灰显 + 「已下架」标记 + 按钮为「上架」（POST listed:true）', async () => {
    setAdmin();
    stubPricingApi({
      models: [
        {
          model_name: 'off-model',
          input_price: 3,
          output_price: 6,
          price_type: 'token',
          listed: false,
        },
      ],
      currencies: { USD: 1, CNY: 2.5 },
      user_billing_mode: 'token',
    });
    renderPage();
    await enableShowAll();
    await waitFor(() => expect(screen.getByText('off-model')).toBeTruthy());

    const row = rowOf('off-model');
    expect(row.className).toContain('mpg-row-delisted');
    expect(within(row).getByText('已下架')).toBeTruthy();

    const btn = within(row).getByRole('button', { name: '上架' });
    fireEvent.click(btn);
    await waitFor(() => expect(lastPriceUpsertBody()).toBeTruthy());
    expect(lastPriceUpsertBody()).toMatchObject({ model: 'off-model', listed: true });
  });

  it('未定价行（priced=false）：标「未定价」+ 价格列「—」+「去配价」入口，无上下架按钮', async () => {
    setAdmin();
    stubPricingApi({
      models: [
        { model_name: 'new-model', priced: false, listed: false },
      ],
      currencies: { USD: 1, CNY: 2.5 },
      user_billing_mode: 'token',
    });
    renderPage();
    await enableShowAll();
    await waitFor(() => expect(screen.getByText('new-model')).toBeTruthy());

    const row = rowOf('new-model');
    // 模型名旁标「未定价」+ 计价类型徽章也是「未定价」
    expect(within(row).getAllByText('未定价').length).toBeGreaterThanOrEqual(1);
    // 价格列显示「—」（未配价 hover 说明；按量价 + 按次价两格都显示）
    expect(within(row).getAllByTitle('该模型尚未配置价格').length).toBeGreaterThanOrEqual(1);
    // 提供「去配价」入口，不显示「已下架」/「上架」按钮
    expect(within(row).getByRole('button', { name: '去配价' })).toBeTruthy();
    expect(within(row).queryByRole('button', { name: '上架' })).toBeNull();
    expect(within(row).queryByText('已下架')).toBeNull();
  });

  it('未定价行点「去配价」保存后：POST 带 listed:true（保存即上架）', async () => {
    setAdmin();
    stubPricingApi({
      models: [{ model_name: 'new-model', priced: false }],
      currencies: { USD: 1, CNY: 2.5 },
      user_billing_mode: 'token',
    });
    renderPage();
    await enableShowAll();
    await waitFor(() => expect(screen.getByText('new-model')).toBeTruthy());

    fireEvent.click(within(rowOf('new-model')).getByRole('button', { name: '去配价' }));
    await waitFor(() => expect(screen.getByLabelText('输入价格（元 / 百万 Token）')).toBeTruthy());
    fireEvent.change(screen.getByLabelText('输入价格（元 / 百万 Token）'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(lastPriceUpsertBody()).toBeTruthy());
    expect(lastPriceUpsertBody()).toMatchObject({
      model: 'new-model',
      input_price: 2,
      price_type: 'token',
      listed: true,
      official_input_price: null,
      official_output_price: null,
      official_cache_price: null,
    });
  });
});

describe('ModelPricePage — 模型倍率（PP-01）', () => {
  it('实付价 = 基准 × 模型倍率 × 本组倍率；行下标注 + hover 公式 + 顶部说明', async () => {
    setAdmin();
    stubPricingApi({
      models: [
        {
          model_name: 'ratio-model',
          input_price: 2,
          output_price: 4,
          cache_price: 1,
          price_type: 'token',
          model_ratio: 2,
        },
      ],
      currencies: { USD: 1, CNY: 2.5 },
      user_group_ratio: 1.5,
      user_group: 'vip',
      user_billing_mode: 'token',
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('ratio-model')).toBeTruthy());

    const row = rowOf('ratio-model');
    // 2×2×1.5=6；4×2×1.5=12；1×2×1.5=3
    expect(within(row).getByText('¥6')).toBeTruthy();
    expect(within(row).getByText('¥12')).toBeTruthy();
    expect(within(row).getByText('¥3')).toBeTruthy();
    expect(within(row).getByText('实付价 · 模型倍率 ×2 · vip ×1.5')).toBeTruthy();
    expect(
      within(row).getByTitle('基准价 ¥2 × 模型倍率 2 × 本组倍率 1.5 = 实付 ¥6'),
    ).toBeTruthy();
    expect(screen.getByText(/下表已显示实付价。.*实付价 = 基准价 × 模型倍率 × 本组倍率/)).toBeTruthy();
    expect(screen.queryByText(/表价为基准价/)).toBeNull();
  });

  it('模型倍率 ≠1 且组倍率 =1：只标模型倍率说明', async () => {
    setAdmin();
    stubPricingApi({
      models: [
        { model_name: 'ratio-only', input_price: 1, output_price: 2, price_type: 'token', model_ratio: 2 },
      ],
      currencies: { USD: 1, CNY: 2.5 },
      user_group_ratio: 1,
      user_group: 'default',
      user_billing_mode: 'token',
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('ratio-only')).toBeTruthy());

    const row = rowOf('ratio-only');
    expect(within(row).getByText('¥2')).toBeTruthy();
    expect(within(row).getByText('实付价 · 模型倍率 ×2')).toBeTruthy();
    expect(
      screen.getByText(/部分模型设有模型倍率。下表已显示实付价：基准价 × 模型倍率 × 本组倍率/),
    ).toBeTruthy();
  });

  it('旧后端缺 model_ratio：降级 1.0（价格不变、无倍率说明）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    expect(within(rowOf('gpt-4o-mini')).getByText('¥2.5')).toBeTruthy();
    expect(screen.queryByText(/部分模型设有模型倍率/)).toBeNull();
  });
});

describe('ModelPricePage — 官方价编辑与展示（PP-04/05/06）', () => {
  it('编辑表单预填官方价 + 当前倍率；修改官方价随保存提交（空 = null）', async () => {
    setAdmin();
    stubPricingApi({
      models: [
        {
          model_name: 'official-edit',
          input_price: 2.5,
          output_price: 10,
          cache_price: 1.25,
          price_type: 'token',
          model_ratio: 2,
          official_input_price: 25,
          official_output_price: 100,
          official_cache_price: 12.5,
        },
      ],
      currencies: { USD: 1, CNY: 2.5 },
      user_billing_mode: 'token',
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('official-edit')).toBeTruthy());
    await enableShowAll();

    fireEvent.click(within(rowOf('official-edit')).getByText('编辑价格'));
    const officialInput = (await screen.findByLabelText(
      '官方输入价（元 / 百万 Token，可空）',
    )) as HTMLInputElement;
    expect(officialInput.value).toBe('25');
    expect(
      (screen.getByLabelText('官方输出价（元 / 百万 Token，可空）') as HTMLInputElement).value,
    ).toBe('100');
    expect(
      (screen.getByLabelText('官方缓存价（元 / 百万 Token，可空）') as HTMLInputElement).value,
    ).toBe('12.5');
    // 模型倍率预填当前值（PP-01）
    expect((screen.getByLabelText('模型倍率（缺省 1.0）') as HTMLInputElement).value).toBe('2');

    fireEvent.change(officialInput, { target: { value: '30' } });
    fireEvent.change(screen.getByLabelText('官方输出价（元 / 百万 Token，可空）'), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(lastPriceUpsertBody()).toBeTruthy());
    expect(lastPriceUpsertBody()).toMatchObject({
      model: 'official-edit',
      official_input_price: 30,
      official_output_price: null,
      official_cache_price: 12.5,
    });
    expect(lastPriceUpsertBody()).not.toHaveProperty('model_ratio');
  });

  it('官方价非法（负数）：拦截提交并提示', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    await enableShowAll();

    fireEvent.click(within(rowOf('gpt-4o-mini')).getByText('编辑价格'));
    await screen.findByLabelText('官方输入价（元 / 百万 Token，可空）');
    fireEvent.change(screen.getByLabelText('官方输入价（元 / 百万 Token，可空）'), {
      target: { value: '-1' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() =>
      expect(screen.getByText('官方价必须是非负数字（留空表示未登记）')).toBeTruthy(),
    );
    expect(lastPriceUpsertBody()).toBeUndefined();
  });

  it('官方价 8 折：显示普通样式徽标（非 1 折醒目档）', async () => {
    setAdmin();
    stubPricingApi({
      models: [
        {
          model_name: 'deal8',
          input_price: 8,
          output_price: 16,
          price_type: 'token',
          official_input_price: 10,
        },
      ],
      currencies: { USD: 1, CNY: 2.5 },
      user_billing_mode: 'token',
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('deal8')).toBeTruthy());

    const badge = within(rowOf('deal8')).getByText('官方价 8 折');
    expect(badge.className).toContain('mpg-official-badge');
    expect(badge.className).toContain('mpg-official-badge-normal');
  });

  it('token 型全 0（无缓存/按次价）：按量价显示「免费」而不是 ¥0', async () => {
    setAdmin();
    stubPricingApi({
      models: [
        { model_name: 'zero-token', input_price: 0, output_price: 0, price_type: 'token' },
      ],
      currencies: { USD: 1, CNY: 2.5 },
      user_billing_mode: 'token',
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('zero-token')).toBeTruthy());

    const row = rowOf('zero-token');
    expect(within(row).getByText('免费', { selector: '.mpg-free' })).toBeTruthy();
    expect(within(row).queryByText('¥0')).toBeNull();
  });
});

describe('ModelPricePage — 管理员客户视图行内编辑（PP-07）', () => {
  it('客户视图直接「编辑价格」改价，无需打开管理开关', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    // 默认客户视图（开关未开）就有编辑入口
    expect(showAllSwitch().getAttribute('aria-checked')).toBe('false');
    fireEvent.click(within(rowOf('gpt-4o-mini')).getByRole('button', { name: '编辑价格' }));
    await screen.findByLabelText('输入价格（元 / 百万 Token）');
    fireEvent.change(screen.getByLabelText('输入价格（元 / 百万 Token）'), {
      target: { value: '3' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(lastPriceUpsertBody()).toBeTruthy());
    expect(lastPriceUpsertBody()).toMatchObject({ model: 'gpt-4o-mini', input_price: 3 });
  });
});

describe('ModelPricePage — USD 汇率提示（PP-10）', () => {
  it('USD 视图 fx=1 且未配置：显示警示条（CNY 视图不显示）', async () => {
    setAdmin();
    stubPricingApi({
      models: [{ model_name: 'm1', input_price: 10, output_price: 20, price_type: 'token' }],
      currencies: { USD: 1, CNY: 1 },
      currencies_configured: { USD: true, CNY: false },
      user_billing_mode: 'token',
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('m1')).toBeTruthy());
    expect(screen.queryByText(/汇率尚未配置（USD 与 CNY 为 1:1）/)).toBeNull();

    fireEvent.change(screen.getByRole('combobox', { name: '货币' }), { target: { value: 'USD' } });
    await waitFor(() =>
      expect(screen.getByText(/汇率尚未配置（USD 与 CNY 为 1:1）/)).toBeTruthy(),
    );
  });

  it('USD 视图 fx=1 且已配置：提示当前汇率为 1:1', async () => {
    setAdmin();
    stubPricingApi({
      models: [{ model_name: 'm1', input_price: 10, output_price: 20, price_type: 'token' }],
      currencies: { USD: 1, CNY: 1 },
      currencies_configured: { USD: true, CNY: true },
      user_billing_mode: 'token',
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('m1')).toBeTruthy());

    fireEvent.change(screen.getByRole('combobox', { name: '货币' }), { target: { value: 'USD' } });
    await waitFor(() =>
      expect(screen.getByText(/当前汇率为 1:1（1 USD = 1 CNY）/)).toBeTruthy(),
    );
  });

  it('USD 视图汇率正常（≠1）：无警示条', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.change(screen.getByRole('combobox', { name: '货币' }), { target: { value: 'USD' } });
    await waitFor(() => expect(within(rowOf('gpt-4o-mini')).getByText('$1')).toBeTruthy());
    expect(screen.queryByText(/当前汇率为 1:1/)).toBeNull();
    expect(screen.queryByText(/汇率尚未配置/)).toBeNull();
  });
});

describe('ModelPricePage — 悬空定价管理（PP-11）', () => {
  it('管理视图合并仅定价目录行：标记 + 删除（DELETE /api/pricing/:model）', async () => {
    setAdmin();
    stubPricingApi(PRICING_DATA, [
      {
        model_name: 'orphan-model',
        input_price: 1,
        output_price: 2,
        price_type: 'token',
        listed: true,
      },
    ]);
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    await enableShowAll();

    await waitFor(() => expect(screen.getByText('orphan-model')).toBeTruthy());
    const row = rowOf('orphan-model');
    expect(within(row).getByText('仅定价目录')).toBeTruthy();
    // 悬空行只能改价 / 删除，不提供上下架（无渠道可上下架）
    expect(within(row).queryByRole('button', { name: '下架' })).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: '删除定价' }));

    await waitFor(() => expect(screen.getByText('确认删除定价？')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));

    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          (c) =>
            String(c[0]).includes('/api/pricing/orphan-model') &&
            (c[1] as RequestInit | undefined)?.method === 'DELETE',
        ),
      ).toBe(true),
    );
    await waitFor(() => expect(screen.getByText('定价已删除')).toBeTruthy());
  });
});

describe('ModelPricePage — admin evidence boundaries', () => {
  it('keeps an exact linked name when opening the complete catalog and never claims its channel is absent', async () => {
    setAdmin();
    const entry = { model_name: 'alpha / exact', input_price: 1, output_price: 2, price_type: 'token' };
    stubPricingApi(PRICING_DATA, [entry, { ...entry, model_name: 'alpha / exact-extended' }]);
    renderPage({ modelPreset: entry.model_name });
    await screen.findByText('当前视图找不到该模型名，可打开定价目录继续核对。');
    fireEvent.click(screen.getByRole('button', { name: '按原名称查定价目录' }));
    await screen.findByText(entry.model_name);
    expect(modelOrder()).toEqual([entry.model_name]);
    expect(within(rowOf(entry.model_name)).getByText('仅定价目录')).toBeTruthy();
    expect(screen.queryByText('无渠道承载')).toBeNull();
  });

  it('shows one conflict without either amount or write actions when snapshots disagree', async () => {
    setAdmin();
    const disputed = { model_name: 'case-model', input_price: 11, output_price: 22, price_type: 'token', listed: true, priced: true };
    stubPricingApi({ ...PRICING_DATA, models: [disputed] }, [{ ...disputed, model_name: 'CASE-MODEL', input_price: 91 }]);
    renderPage();
    await screen.findByText(disputed.model_name);
    await enableShowAll();
    await screen.findByText('同名价格记录不一致。已暂停显示价格和编辑，请刷新后核对。');
    const row = within(rowOf(disputed.model_name));
    expect(row.getByText('公开快照与定价目录的不同字段：输入价')).toBeTruthy();
    expect(row.queryByText(/有多条同名记录|查看已保存的候选记录/)).toBeNull();
    expect(row.queryByRole('button', { name: /编辑价格|删除定价|下架/ })).toBeNull();
    expect(row.queryByText(/\$|¥/)).toBeNull();
    fireEvent.click(within(screen.getByRole('group', { name: '价格状态' })).getByRole('button', { name: /待核对.*1/ }));
    expect(modelOrder()).toEqual([disputed.model_name]);
    expect(fetchMock.mock.calls.every(([, init]) => (init as RequestInit | undefined)?.method !== 'POST')).toBe(true);
  });

  it('identifies duplicate sources without choosing prices or comparing an arbitrary pair', async () => {
    setAdmin();
    const entry = { model_name: 'same-price-name', input_price: 11, output_price: 12, price_type: 'token', priced: true };
    const variant = { ...entry, model_name: 'SAME-PRICE-NAME', input_price: 23 };
    const spaced = { ...variant, model_name: ' SAME-PRICE-NAME ', cache_price: null, input_price: 34, listed: false };
    stubPricingApi({ ...PRICING_DATA, models: [entry, variant] }, [spaced, entry, { ...entry, cache_price: 0, listed: true }]);
    renderPage();
    await screen.findByText(/同名价格记录不一致/);
    expect(screen.queryByText('公开价格快照中有重复的对外名。')).toBeNull();
    expect(screen.queryByText(/查看已保存的候选记录/)).toBeNull();
    await enableShowAll();
    const row = within((await screen.findByText('定价目录中有多条同名记录。')).closest('tr')!);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/pricing/conflicts'))).toBe(true));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(row.getByText('公开价格快照中有重复的对外名。')).toBeTruthy();
    expect(row.queryByText(/公开快照与定价目录的不同字段/)).toBeNull();
    const summary = row.getByText('查看已保存的候选记录（3 条）');
    const details = summary.closest('details')!;
    expect(details.open).toBe(false);
    const calls = fetchMock.mock.calls.length;
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    const view = within(details);
    expect(view.getByText('候选记录的不同字段：输入价, 缓存价, 上架状态')).toBeTruthy();
    const records = view.getAllByRole('listitem');
    expect(records).toHaveLength(3);
    expect(records[0].querySelector('code')?.textContent).toBe('" SAME-PRICE-NAME "');
    expect(within(records[0]).getByText('34')).toBeTruthy();
    expect(within(records[0]).getByText('null')).toBeTruthy();
    expect(within(records[0]).getByText('false')).toBeTruthy();
    expect(within(records[1]).getByText('缓存价').nextElementSibling?.textContent).toBe('未返回');
    expect(within(records[2]).getByText('0')).toBeTruthy();
    expect(fetchMock.mock.calls).toHaveLength(calls);
    expect(row.queryByText(/\$|¥/)).toBeNull();
    expect(row.queryByRole('button')).toBeNull();
  });

  it('classifies matching and differing duplicate candidates with raw units and audit evidence', async () => {
    setAdmin();
    const sameA = { model_name: 'MiMo-V2-Flash', input_price: 1, output_price: 0, cache_price: null, count_price: null, price_type: 'count', listed: true, priced: true };
    const sameB = { ...sameA, model_name: 'mimo-v2-flash' };
    const diffA = { model_name: 'DeepSeek-V4-Flash', input_price: 10, output_price: 20, cache_price: null, count_price: null, price_type: 'token', listed: true, priced: true };
    const diffB = { ...diffA, model_name: 'deepseek-v4-flash', input_price: 2, output_price: 3, official_input_price: 1 };
    stubPricingApi({ ...PRICING_DATA, models: [sameA, diffA] }, [sameA, sameB, diffA, diffB]);
    renderPage();
    await screen.findByText('MiMo-V2-Flash');
    await enableShowAll();
    await screen.findAllByText('定价目录中有多条同名记录。');
    fireEvent.click(within(screen.getByRole('group', { name: '价格状态' })).getByRole('button', { name: /待核对.*2/ }));

    const summary = (await screen.findByText('冲突核对')).closest('.mpg-conflict-summary')!;
    expect(summary.textContent).toContain('可见字段一致 1 条');
    expect(summary.textContent).toContain('存在差异 1 条');

    const sameRow = within(rowOf('MiMo-V2-Flash'));
    expect(sameRow.getByText(/已保存候选的可见计价字段一致/)).toBeTruthy();
    expect(sameRow.queryByText(/已保存候选的可见计价字段存在差异/)).toBeNull();
    expect(sameRow.queryByText(/候选记录的不同字段/)).toBeNull();
    const sameDetails = sameRow.getByText('查看已保存的候选记录（2 条）').closest('details')!;
    fireEvent.click(sameDetails.querySelector('summary')!);
    const sameView = within(sameDetails);
    expect(sameView.getByText('原始值按以下口径阅读，不做换算：token 型的输入/输出/缓存价为人民币/百万 Token；count 型的输入价和按次价为人民币/次。')).toBeTruthy();
    expect(sameView.getByText('查看审计日志').closest('a')?.getAttribute('href')).toBe('/logs?tab=audits');
    expect(sameView.getByText(/冲突记录已暂停写入/)).toBeTruthy();
    expect(sameRow.queryByText(/\$|¥/)).toBeNull();

    const diffRow = within(rowOf('DeepSeek-V4-Flash'));
    expect(diffRow.getByText(/已保存候选的可见计价字段存在差异/)).toBeTruthy();
    const diffDetails = diffRow.getByText('查看已保存的候选记录（2 条）').closest('details')!;
    fireEvent.click(diffDetails.querySelector('summary')!);
    expect(within(diffDetails).getByText('候选记录的不同字段：输入价, 输出价')).toBeTruthy();
    expect(diffRow.queryByText(/\$|¥/)).toBeNull();
  });

  it('resolves only the selected raw record with snapshot CAS and offers audit-based rollback', async () => {
    setAdmin();
    const a = { model_name: 'CASE-MODEL', input_price: 1, output_price: 2, price_type: 'token', listed: true, priced: true };
    const b = { ...a, model_name: 'case-model', input_price: 9 };
    const conflict = {
      model_key: 'case-model', display_name: 'case-model', classification: 'different',
      diff_fields: ['input_price'], snapshot_sha256: 'snap-1',
      candidates: [{ storage_key: 'k-a', ...a }, { storage_key: 'k-b', ...b }],
    };
    const resolved = {
      model_key: 'case-model', kept: { storage_key: 'k-a', ...a },
      before: conflict.candidates, after: [{ storage_key: 'k-a', ...a }],
      removed: [{ storage_key: 'k-b', ...b }],
      audit_id: 'audit-resolve-1', snapshot_sha256_after: 'snap-2',
    };
    const rolledBack = {
      model_key: 'case-model', before: [{ storage_key: 'k-a', ...a }], after: conflict.candidates,
      restored: [{ storage_key: 'k-b', ...b }], audit_id: 'audit-rollback-1',
    };
    const writes: Array<{ path: string; body: Record<string, unknown> }> = [];
    stubPricingApi({ ...PRICING_DATA, models: [a] }, [a, b], [conflict]);
    const good = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const path = String(url);
      if (path.endsWith('/api/pricing/conflicts/resolve')) {
        writes.push({ path, body: JSON.parse(String(init?.body)) });
        return Promise.resolve(jsonResponse({ success: true, data: resolved }));
      }
      if (path.endsWith('/api/pricing/conflicts/rollback')) {
        writes.push({ path, body: JSON.parse(String(init?.body)) });
        return Promise.resolve(jsonResponse({ success: true, data: rolledBack }));
      }
      return good(url, init);
    });
    renderPage();
    await screen.findByText('CASE-MODEL');
    await enableShowAll();
    const select = await screen.findByRole('combobox', { name: '选择要保留的原始记录' }) as HTMLSelectElement;
    expect(select.value).toBe('');
    const resolveButton = screen.getByRole('button', { name: '处理冲突' }) as HTMLButtonElement;
    expect(resolveButton.disabled).toBe(true);
    const row = within(rowOf('CASE-MODEL'));
    expect(row.getByText(/确有差异/)).toBeTruthy();
    expect(row.getByText(/差异字段：输入价/)).toBeTruthy();

    fireEvent.change(select, { target: { value: 'k-a' } });
    expect(resolveButton.disabled).toBe(false);
    fireEvent.click(resolveButton);
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText('将只保留所选记录并删除其余同名记录；以下为原始字段，不换算。')).toBeTruthy();
    expect(dialog.getByText(/^所选记录：/)).toBeTruthy();
    expect(dialog.getByText(/^将删除的其他记录：/)).toBeTruthy();
    expect(dialog.getByText('"CASE-MODEL"')).toBeTruthy();
    expect(dialog.getByText('"case-model"')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: '确认保留记录' }));

    await waitFor(() => expect(screen.getByText('冲突已处理')).toBeTruthy());
    expect(writes).toEqual([{
      path: expect.stringMatching(/\/api\/pricing\/conflicts\/resolve$/),
      body: { model: 'case-model', keep_model_name: 'CASE-MODEL', expected_snapshot_sha256: 'snap-1' },
    }]);
    const panel = within(screen.getByRole('region', { name: '冲突处理结果' }));
    expect(panel.getByText('保留记录')).toBeTruthy();
    expect(panel.getByText('保存前')).toBeTruthy();
    expect(panel.getByText('保存后')).toBeTruthy();
    expect(panel.getByText('移除记录')).toBeTruthy();
    expect(panel.getByText('audit-resolve-1')).toBeTruthy();
    expect(screen.getByRole('region', { name: '冲突处理结果' }).textContent).toContain('k-b');

    fireEvent.click(panel.getByRole('button', { name: '回退此变更' }));
    await waitFor(() => expect(screen.getByText('回退完成')).toBeTruthy());
    expect(writes[1]).toEqual({
      path: expect.stringMatching(/\/api\/pricing\/conflicts\/rollback$/),
      body: { audit_id: 'audit-resolve-1', expected_snapshot_sha256: 'snap-2' },
    });
    const rolledPanel = within(screen.getByRole('region', { name: '冲突处理结果' }));
    expect(rolledPanel.getByText('恢复记录')).toBeTruthy();
    expect(rolledPanel.getByText('audit-rollback-1')).toBeTruthy();
  });

  it('keeps conflicts read-only and reports CAS staleness when resolution or rollback fails', async () => {
    setAdmin();
    const a = { model_name: 'CASE-MODEL', input_price: 1, output_price: 2, price_type: 'token', listed: true, priced: true };
    const b = { ...a, model_name: 'case-model', input_price: 9 };
    const conflict = {
      model_key: 'case-model', display_name: 'case-model', classification: 'different',
      diff_fields: ['input_price'], snapshot_sha256: 'snap-1',
      candidates: [{ storage_key: 'k-a', ...a }, { storage_key: 'k-b', ...b }],
    };
    const resolved = {
      model_key: 'case-model', kept: { storage_key: 'k-a', ...a },
      before: conflict.candidates, after: [{ storage_key: 'k-a', ...a }], removed: [],
      audit_id: 'audit-resolve-1', snapshot_sha256_after: 'snap-2',
    };
    let resolveAttempts = 0;
    let rollbackAttempts = 0;
    stubPricingApi({ ...PRICING_DATA, models: [a] }, [a, b], [conflict]);
    const good = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const path = String(url);
      if (path.endsWith('/api/pricing/conflicts/resolve')) {
        resolveAttempts += 1;
        if (resolveAttempts === 1) {
          return Promise.resolve(jsonResponse({ success: false, error: 'stale snapshot' }, 409));
        }
        return Promise.resolve(jsonResponse({ success: true, data: resolved }));
      }
      if (path.endsWith('/api/pricing/conflicts/rollback')) {
        rollbackAttempts += 1;
        return Promise.resolve(jsonResponse({ success: false, error: 'stale snapshot' }, 409));
      }
      return good(url, init);
    });
    renderPage();
    await screen.findByText('CASE-MODEL');
    await enableShowAll();
    const select = await screen.findByRole('combobox', { name: '选择要保留的原始记录' });
    fireEvent.change(select, { target: { value: 'k-b' } });
    fireEvent.click(screen.getByRole('button', { name: '处理冲突' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '确认保留记录' }));
    await waitFor(() => expect(screen.getByText('冲突状态或快照已变化，已刷新列表，请重新核对。')).toBeTruthy());
    expect(screen.queryByRole('region', { name: '冲突处理结果' })).toBeNull();
    expect(screen.getByRole('combobox', { name: '选择要保留的原始记录' })).toBeTruthy();

    fireEvent.change(screen.getByRole('combobox', { name: '选择要保留的原始记录' }), { target: { value: 'k-b' } });
    fireEvent.click(screen.getByRole('button', { name: '处理冲突' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '确认保留记录' }));
    await waitFor(() => expect(screen.getByText('冲突已处理')).toBeTruthy());
    const panel = within(screen.getByRole('region', { name: '冲突处理结果' }));
    fireEvent.click(panel.getByRole('button', { name: '回退此变更' }));
    await waitFor(() => expect(rollbackAttempts).toBe(1));
    await waitFor(() => expect((panel.getByRole('button', { name: '回退此变更' }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByText('冲突已处理')).toBeTruthy();
  });

  it('hides conflict resolution controls when the conflicts endpoint fails', async () => {
    setAdmin();
    const a = { model_name: 'CASE-MODEL', input_price: 1, output_price: 2, price_type: 'token', listed: true, priced: true };
    const b = { ...a, model_name: 'case-model', input_price: 9 };
    stubPricingApi({ ...PRICING_DATA, models: [a] }, [a, b]);
    const good = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).includes('/api/pricing/conflicts')) {
        return Promise.resolve(jsonResponse({ success: false, error: 'not found' }, 404));
      }
      return good(url, init);
    });
    renderPage();
    await screen.findByText('CASE-MODEL');
    await enableShowAll();
    await screen.findByText('定价目录中有多条同名记录。');
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/pricing/conflicts'))).toBe(true));
    const row = within(rowOf('CASE-MODEL'));
    expect(row.getByText('查看已保存的候选记录（2 条）')).toBeTruthy();
    expect(row.queryByRole('button', { name: '处理冲突' })).toBeNull();
    expect(row.queryByRole('combobox', { name: '选择要保留的原始记录' })).toBeNull();
    expect(row.queryByText(/\$|¥/)).toBeNull();
  });

  it('displays saved relationships only in management mode, separates recorded zero from unknown', async () => {
    setAdmin();
    stubPricingApi(PRICING_DATA);
    const good = fetchMock.getMockImplementation()!;
    const sales = [{
      sales_model: 'gpt-4o-mini', price_status: 'priced',
      provider_count: 2, channel_count: 2, eligible_channel_count: 1, upstream_model_count: 2,
      coverage: 'saved_declared_channels_only',
      relationships: [
        { channel_id: 'channel-a', channel_name: 'source-known', provider: 'fixture',
          routing_model: 'gpt-4o-mini', upstream_model: 'upstream-a', state: 'candidate',
          cost: { price_type: 'token', unit_status: 'unverified', input_price: 0, output_price: 5 } },
        { channel_id: 'channel-b', channel_name: 'source-unknown', provider: 'fixture',
          routing_model: 'gpt-4o-mini', upstream_model: 'upstream-b', state: 'blocked' },
      ],
    }];
    fetchMock.mockImplementation((url: string, init?: RequestInit) => String(url).includes('/api/pricing?include_relationships=true')
      ? Promise.resolve(jsonResponse({ success: true, data: [], sales_catalog: sales }))
      : good(url, init));
    renderPage();
    await screen.findByText('gpt-4o-mini');
    fireEvent.click(within(rowOf('gpt-4o-mini')).getByRole('button', { name: 'gpt-4o-mini' }));
    expect(screen.queryByRole('region', { name: '上游关联与成本' })).toBeNull();
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes('include_relationships=true'))).toBe(false);

    await enableShowAll();
    await screen.findByText('source-known');
    const saved = within(screen.getByRole('region', { name: '上游关联与成本' }));
    expect(saved.getByText(/输入 0.*输出 5.*缓存 —/)).toBeTruthy();
    expect(saved.getByText('上游成本单位未核实，不能计算毛利风险。')).toBeTruthy();
    const unknown = saved.getByText('source-unknown').closest('li')!;
    expect(within(unknown).getByText('未知上游成本')).toBeTruthy();
    expect(unknown.textContent).not.toContain('¥0');
    expect(within(unknown).getByText('配置中不可用')).toBeTruthy();
  });

  it('includes only authoritative pending and conflict identities missing from public pricing', async () => {
    setAdmin();
    stubPricingApi(PRICING_DATA);
    const good = fetchMock.getMockImplementation()!;
    const sales = [
      ['  PENDING-NAME  ', 'pending'], ['conflict-name', 'conflict'],
      ['priced-without-record', 'priced'], ['gpt-4o-mini ', 'priced'],
      [' duplicate-name ', 'pending'], ['DUPLICATE-NAME', 'conflict'],
    ].map(([sales_model, price_status]) => ({
      sales_model, price_status, coverage: 'saved_declared_channels_only', relationships: [],
      eligible_channel_count: 0,
    }));
    fetchMock.mockImplementation((url: string, init?: RequestInit) => String(url).includes('include_relationships=true')
      ? Promise.resolve(jsonResponse({ success: true, data: [], sales_catalog: sales }))
      : good(url, init));
    renderPage();
    await screen.findByText('gpt-4o-mini');
    expect(screen.queryByText('PENDING-NAME')).toBeNull();
    await enableShowAll();
    const pending = await screen.findByRole('button', { name: 'PENDING-NAME' });
    expect(within(pending.closest('tr')!).getByRole('button', { name: '去配价' })).toBeTruthy();
    expect(pending.closest('tr')?.textContent).not.toMatch(/免费|\$0|¥0/);
    const conflict = (await screen.findByText('conflict-name')).closest('tr')!;
    expect(within(conflict).getByText(/同名价格记录不一致/)).toBeTruthy();
    expect(within(conflict).getByText('定价目录中有多条同名记录。')).toBeTruthy();
    expect(within(conflict).queryByRole('button')).toBeNull();
    expect(within(conflict).queryByText(/查看已保存的候选记录/)).toBeNull();
    expect(screen.getAllByText('duplicate-name')).toHaveLength(1);
    expect(within(rowOf('duplicate-name')).getByText('销售关联目录中有重复的对外名。')).toBeTruthy();
    expect(screen.getAllByText('gpt-4o-mini')).toHaveLength(1);
    expect(screen.queryByText('priced-without-record')).toBeNull();
  });

  it('filters zero saved candidates separately from unknown or unverified procurement cost', async () => {
    setAdmin();
    stubPricingApi(PRICING_DATA);
    const good = fetchMock.getMockImplementation()!;
    const source = { channel_id: 'fixture', channel_name: 'fixture', provider: 'fixture',
      routing_model: 'route', upstream_model: 'model', state: 'candidate' };
    const sales = [
      ['zero-candidates', []],
      ['no-cost', [source]],
      ['unknown-unit', [{ ...source, cost: { unit_status: 'unverified', input_price: 0 } }]],
      ['explicit-free-cost', [{ ...source, cost: { unit_status: 'unit_independent_free' } }]],
    ].map(([sales_model, relationships]) => ({
      sales_model, price_status: 'pending', coverage: 'saved_declared_channels_only', relationships,
      eligible_channel_count: relationships.length,
    }));
    fetchMock.mockImplementation((url: string, init?: RequestInit) => String(url).includes('include_relationships=true')
      ? Promise.resolve(jsonResponse({ success: true, data: [], sales_catalog: sales }))
      : good(url, init));
    renderPage();
    await screen.findByText('gpt-4o-mini');
    expect(screen.queryByLabelText('已保存渠道')).toBeNull();
    await enableShowAll();
    await screen.findByText('explicit-free-cost');
    const filter = screen.getByLabelText('已保存渠道');
    fireEvent.change(filter, { target: { value: 'no-candidate' } });
    expect(modelOrder()).toEqual(['zero-candidates']);
    fireEvent.change(filter, { target: { value: 'unknown-cost' } });
    expect(modelOrder()).toEqual(expect.arrayContaining(['zero-candidates', 'no-cost', 'unknown-unit', 'gpt-4o-mini']));
    expect(modelOrder()).not.toContain('explicit-free-cost');
    fireEvent.change(filter, { target: { value: 'all' } });
    expect(modelOrder()).toContain('explicit-free-cost');
  });

  it('gates exact CAS by capability, reviews eligible rows, and surfaces partial outcomes', async () => {
    setAdmin();
    stubPricingApi(PRICING_DATA);
    const good = fetchMock.getMockImplementation()!;
    const record = (model_name: string) => ({
      model_name, input_price: 4, output_price: 7, cache_price: null, count_price: null,
      official_input_price: null, official_output_price: null, official_cache_price: null,
      price_type: 'token', listed: true, created_at: 1700, updated_at: 1800,
    });
    const a = record('bulk-fixture-a');
    const b = record('bulk-fixture-b');
    const conflict = record('bulk-conflict');
    const incomplete = { ...record('bulk-incomplete'), cache_price: undefined };
    const sales = [a, b, conflict, incomplete].map(row => ({
      sales_model: row.model_name, price_status: row === conflict ? 'conflict' : 'priced',
      coverage: 'saved_declared_channels_only', relationships: [], eligible_channel_count: 0,
    }));
    const writes: unknown[] = [];
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const path = String(url);
      if (path.includes('include_relationships=true')) return Promise.resolve(jsonResponse({
        success: true, data: [a, b, conflict, incomplete], sales_catalog: sales, listing_cas_version: 1,
      }));
      if (path.endsWith('/api/pricing') && init?.method === 'POST') {
        writes.push(JSON.parse(String(init.body)));
        return Promise.resolve(jsonResponse({
          success: false, data: { status: 'partial', rows: [
            { model: a.model_name, status: 'applied' }, { model: b.model_name, status: 'stale' },
          ] },
        }));
      }
      return good(url, init);
    });
    renderPage();
    await screen.findByText('gpt-4o-mini');
    expect(screen.queryByRole('button', { name: '批量上下架' })).toBeNull();
    await enableShowAll();
    fireEvent.click(await screen.findByRole('button', { name: '批量上下架' }));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('目标状态'), { target: { value: 'off' } });
    fireEvent.click(dialog.getByRole('checkbox', { name: a.model_name }));
    fireEvent.click(dialog.getByRole('checkbox', { name: b.model_name }));
    expect(dialog.getAllByRole('checkbox')).toHaveLength(2);
    fireEvent.click(dialog.getByRole('button', { name: '核对所选模型' }));
    expect(dialog.getByText(/bulk-fixture-a.*已上架.*下架/)).toBeTruthy();
    expect(writes).toHaveLength(0);
    fireEvent.click(dialog.getByRole('button', { name: '确认批量上下架' }));
    expect(await dialog.findByText('部分项目已保存，不会自动回滚')).toBeTruthy();
    expect(dialog.getByText('bulk-fixture-a · 已保存')).toBeTruthy();
    expect(dialog.getByText('bulk-fixture-b · 记录已变更')).toBeTruthy();
    expect(writes).toEqual([{ listing_changes: [
      { model: a.model_name, listed: false, expected: a },
      { model: b.model_name, listed: false, expected: b },
    ] }]);
  });

  it('hides bulk listing before the server advertises the CAS capability', async () => {
    setAdmin();
    stubPricingApi(PRICING_DATA, [{ model_name: 'old-server-record', listed: true, input_price: 1, output_price: 2 }]);
    renderPage();
    await screen.findByText('gpt-4o-mini');
    await enableShowAll();
    await screen.findByText('old-server-record');
    expect(screen.queryByRole('button', { name: '批量上下架' })).toBeNull();
  });

  function stubV2Pricing({
    version = 2, base = 'ready', ratios = 'ready', outcome = 'complete',
  }: { version?: number; base?: string; ratios?: string; outcome?: string } = {}) {
    const price = {
      model_name: 'v2-token', price_type: 'token', input_price: 4, output_price: 7, cache_price: 1,
      count_price: null, official_input_price: null, official_output_price: null, official_cache_price: null,
      listed: true, created_at: 100, updated_at: 200,
    };
    const count = { ...price, model_name: 'v2-count', price_type: 'count', cache_price: null, output_price: 0 };
    const conflict = { ...price, model_name: 'v2-ratio-conflict' };
    const noRatioEvidence = { ...price, model_name: 'v2-ratio-unknown' };
    const sales = [price, count, conflict, noRatioEvidence];
    const writes: unknown[] = [];
    stubPricingApi(PRICING_DATA);
    const good = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const path = String(url);
      if (path.includes('include_relationships=true')) return Promise.resolve(jsonResponse({
        success: true, data: sales, listing_cas_version: 1,
        pricing_batch_capability: { version, base_prices: base, model_ratios: ratios },
        sales_catalog: sales.map(row => ({ sales_model: row.model_name, price_status: 'priced',
          coverage: 'saved_declared_channels_only', eligible_channel_count: 0, relationships: [] })),
        model_ratio_expectations: [
          { model_name: price.model_name, state: 'absent' },
          { model_name: count.model_name, state: 'configured', value: 1 },
          { model_name: conflict.model_name, state: 'conflict' },
        ],
      }));
      if (path.endsWith('/api/pricing') && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body));
        writes.push(parsed);
        const changes = parsed.base_price_changes ?? parsed.model_ratio_changes;
        return Promise.resolve(jsonResponse({ success: outcome === 'complete', data: {
          capability_version: outcome === 'wrong-version' ? 1 : 2, status: outcome,
          rows: changes.map((row: { model: string }, index: number) => ({
            model: row.model, status: outcome === 'complete' ? 'applied' : index === 0 ? 'applied' : 'stale',
          })),
        } }));
      }
      return good(url, init);
    });
    return { price, count, writes };
  }

  it('requires V2 readiness independently of the existing listing capability', async () => {
    setAdmin();
    stubV2Pricing({ version: 1 });
    renderPage();
    await screen.findByText('gpt-4o-mini');
    await enableShowAll();
    await screen.findByText('v2-token');
    expect(screen.getByRole('button', { name: '批量上下架' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '批量调基础价' })).toBeNull();
    expect(screen.queryByRole('button', { name: '批量调模型倍率' })).toBeNull();
  });

  it('reviews only explicit base patches with exact expectations, rejecting unsafe zero and count output', async () => {
    setAdmin();
    const { price, count, writes } = stubV2Pricing({ ratios: 'unavailable', outcome: 'partial' });
    renderPage();
    await screen.findByText('gpt-4o-mini');
    await enableShowAll();
    fireEvent.click(await screen.findByRole('button', { name: '批量调基础价' }));
    expect(screen.queryByRole('button', { name: '批量调模型倍率' })).toBeNull();
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(dialog.getByRole('checkbox', { name: price.model_name }));
    fireEvent.click(dialog.getByRole('checkbox', { name: count.model_name }));
    const tokens = within(dialog.getByRole('checkbox', { name: price.model_name }).closest('li')!);
    const calls = within(dialog.getByRole('checkbox', { name: count.model_name }).closest('li')!);
    expect(calls.queryByRole('textbox', { name: /输出基础价/ })).toBeNull();
    fireEvent.change(tokens.getByRole('textbox', { name: /输入基础价/ }), { target: { value: '0' } });
    fireEvent.change(tokens.getByRole('textbox', { name: /输出基础价/ }), { target: { value: '0' } });
    fireEvent.click(tokens.getByRole('checkbox', { name: '清除缓存基础价' }));
    fireEvent.change(calls.getByRole('textbox', { name: /输入基础价/ }), { target: { value: '6.5' } });
    expect((dialog.getByRole('button', { name: '核对所选模型' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(tokens.getByRole('textbox', { name: /输入基础价/ }), { target: { value: '' } });
    fireEvent.change(tokens.getByRole('textbox', { name: /输出基础价/ }), { target: { value: '' } });
    fireEvent.click(dialog.getByRole('button', { name: '核对所选模型' }));
    expect(dialog.getByText(/缓存基础价.*1.*清除/)).toBeTruthy();
    expect(writes).toHaveLength(0);
    fireEvent.click(dialog.getByRole('button', { name: '确认批量调整' }));
    expect(await dialog.findByText('部分项目已保存，不会自动回滚')).toBeTruthy();
    expect(dialog.getByText(/记录已变更/)).toBeTruthy();
    expect(writes).toEqual([{ capability_version: 2, base_price_changes: [
      { model: price.model_name, expected: price, patch: { cache_price: null } },
      { model: count.model_name, expected: count, patch: { input_price: 6.5 } },
    ] }]);
  });

  it('uses confirmed absent and true stored 1 for ratio CAS, not missing raw ratios or effective defaults', async () => {
    setAdmin();
    const { price, count, writes } = stubV2Pricing({ base: 'unavailable' });
    renderPage();
    await screen.findByText('gpt-4o-mini');
    await enableShowAll();
    fireEvent.click(await screen.findByRole('button', { name: '批量调模型倍率' }));
    expect(screen.queryByRole('button', { name: '批量调基础价' })).toBeNull();
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getAllByRole('checkbox')).toHaveLength(2);
    fireEvent.click(dialog.getByRole('checkbox', { name: price.model_name }));
    fireEvent.click(dialog.getByRole('checkbox', { name: count.model_name }));
    const absent = within(dialog.getByRole('checkbox', { name: price.model_name }).closest('li')!);
    const configured = within(dialog.getByRole('checkbox', { name: count.model_name }).closest('li')!);
    expect(absent.getByText(/当前显式倍率.*未覆盖/)).toBeTruthy();
    expect(configured.getByText(/当前显式倍率.*×1/)).toBeTruthy();
    fireEvent.change(absent.getByRole('textbox', { name: '新模型倍率' }), { target: { value: '0' } });
    fireEvent.click(configured.getByRole('checkbox', { name: /清除显式覆盖/ }));
    expect((dialog.getByRole('button', { name: '核对所选模型' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(absent.getByRole('textbox', { name: '新模型倍率' }), { target: { value: '1.25' } });
    fireEvent.click(dialog.getByRole('button', { name: '核对所选模型' }));
    expect(dialog.getByText(/清除显式覆盖，不预报最终计费倍率/)).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: '确认批量调整' }));
    expect(await dialog.findByText('本批已完成')).toBeTruthy();
    expect(writes).toEqual([{ capability_version: 2, model_ratio_changes: [
      { model: price.model_name, expected: null, value: 1.25 },
      { model: count.model_name, expected: 1, value: null },
    ] }]);
  });

  it('locks a V2 batch with an unrecognized result and does not retry via either mode', async () => {
    setAdmin();
    const { price, writes } = stubV2Pricing({ outcome: 'wrong-version' });
    renderPage();
    await screen.findByText('gpt-4o-mini');
    await enableShowAll();
    fireEvent.click(await screen.findByRole('button', { name: '批量调基础价' }));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(dialog.getByRole('checkbox', { name: price.model_name }));
    fireEvent.change(dialog.getByRole('textbox', { name: /输入基础价/ }), { target: { value: '8' } });
    fireEvent.click(dialog.getByRole('button', { name: '核对所选模型' }));
    fireEvent.click(dialog.getByRole('button', { name: '确认批量调整' }));
    expect(await dialog.findByText(/持久化结果未知，请核实后再操作/)).toBeTruthy();
    const close = dialog.getAllByRole('button', { name: '关闭' }).find(button => button.textContent === '关闭')!;
    await waitFor(() => expect((close as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(close);
    fireEvent.click(screen.getByRole('button', { name: '批量调模型倍率' }));
    expect(within(await screen.findByRole('dialog')).getByText(/持久化结果未知，请核实后再操作/)).toBeTruthy();
    expect(writes).toHaveLength(1);
  });

  it('does not call a failed catalog lookup zero results or expose edit for a partial snapshot', async () => {
    setAdmin();
    stubPricingApi(PRICING_DATA);
    const good = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => String(url).includes('/api/pricing?include_relationships=true')
      ? Promise.resolve(jsonResponse({ success: false }))
      : good(url, init));
    renderPage();
    await screen.findByText('gpt-4o-mini');
    await enableShowAll();
    await screen.findByText('定价目录加载失败，部分模型可能未显示。');
    expect(screen.getByText(/目录未核全 · 已显示/)).toBeTruthy();
    expect(within(rowOf('gpt-4o-mini')).getByRole('button', { name: '编辑价格' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(screen.getByRole('group', { name: '价格状态' })).getByRole('button', { name: /仅定价目录.*—/ }));
    expect(screen.getByText('定价目录未核全，暂不能确认没有匹配记录。')).toBeTruthy();
  });
});

describe('ModelPricePage — 客户可见性（priced/listed 过滤）', () => {
  /** 一行可见 + 未定价 + 已下架 的混合快照（后端对普通用户本应已过滤）。 */
  const MIXED = {
    models: [
      {
        model_name: 'visible-token',
        input_price: 1,
        output_price: 2,
        price_type: 'token',
        priced: true,
        listed: true,
      },
      { model_name: 'hidden-unpriced', priced: false, listed: false },
      {
        model_name: 'hidden-delisted',
        input_price: 3,
        output_price: 6,
        price_type: 'token',
        priced: true,
        listed: false,
      },
    ],
    currencies: { USD: 1, CNY: 2.5 },
    user_billing_mode: 'token',
  };

  it('管理目录按状态分开统计，收起高级筛选后仍能重置并保留搜索', async () => {
    setAdmin();
    stubPricingApi(MIXED, [{ model_name: 'extra-entry', input_price: 1, output_price: 1 }]);
    renderPage();
    await screen.findByText('visible-token');
    await enableShowAll();
    await screen.findByText('extra-entry');
    const statuses = within(screen.getByRole('group', { name: '价格状态' }));
    fireEvent.click(statuses.getByRole('button', { name: /仅定价目录.*1/ }));
    expect(modelOrder()).toEqual(['extra-entry']);
    fireEvent.click(statuses.getByRole('button', { name: /未定价.*1/ }));
    expect(modelOrder()).toEqual(['hidden-unpriced']);
    fireEvent.click(statuses.getByRole('button', { name: /已下架.*1/ }));
    expect(modelOrder()).toEqual(['hidden-delisted']);
    fireEvent.click(statuses.getByRole('button', { name: /全部状态.*4/ }));
    const search = screen.getByRole('textbox', { name: '搜索模型' });
    fireEvent.change(search, { target: { value: 'hidden  d' } });
    fireEvent.click(within(cacheGroup()).getByRole('button', { name: '未配置缓存价' }));
    expect(modelOrder()).toEqual(['hidden-delisted']);
    const toggle = screen.getByRole('button', { name: '筛选' });
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: '重置高级筛选' }));
    expect(document.activeElement).toBe(toggle);
    expect(modelOrder().sort()).toEqual(['hidden-delisted', 'hidden-unpriced']);
    fireEvent.click(showAllSwitch());
    expect(screen.queryByRole('group', { name: '价格状态' })).toBeNull();
    expect(screen.queryByText('hidden-delisted')).toBeNull();
  });

  it('非管理员：priced=false / listed=false 行即使后端误下发也不渲染', async () => {
    stubPricingApi(MIXED);
    renderPage();
    await waitFor(() => expect(screen.getByText('visible-token')).toBeTruthy());

    expect(screen.queryByText('hidden-unpriced')).toBeNull();
    expect(screen.queryByText('hidden-delisted')).toBeNull();
    // 计数只算客户可见行
    expect(screen.getByText('共 1 个模型')).toBeTruthy();
    // 客户视图不应出现未定价/已下架标记与行内操作
    expect(screen.queryByText('未定价')).toBeNull();
    expect(screen.queryByText('已下架')).toBeNull();
    expect(screen.queryByText('编辑价格')).toBeNull();
  });

  it('管理员默认客户视图：不可见行不渲染；在售行保留行内「编辑价格」；打开开关后显示全集与操作', async () => {
    setAdmin();
    stubPricingApi(MIXED);
    renderPage();
    await waitFor(() => expect(screen.getByText('visible-token')).toBeTruthy());

    // 默认（开关关）= 客户视图：不可见行不渲染、无「计价类型」列
    expect(showAllSwitch().getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByText('hidden-unpriced')).toBeNull();
    expect(screen.queryByText('hidden-delisted')).toBeNull();
    expect(screen.queryByRole('columnheader', { name: '计价类型' })).toBeNull();
    expect(screen.getByText('共 1 个模型')).toBeTruthy();
    // PP-07：管理员在客户视图也能直接改在售模型价格（不必先开「显示未定价/已下架」）
    expect(screen.getByRole('columnheader', { name: '操作' })).toBeTruthy();
    expect(within(rowOf('visible-token')).getByRole('button', { name: '编辑价格' })).toBeTruthy();

    // 开关打开 = 全集 + 行内操作
    await enableShowAll();
    await waitFor(() => {
      expect(screen.getByText('hidden-unpriced')).toBeTruthy();
      expect(screen.getByText('hidden-delisted')).toBeTruthy();
    });
    expect(screen.getByRole('columnheader', { name: '操作' })).toBeTruthy();
    expect(screen.getByText('可见 1 / 共 3 个模型')).toBeTruthy();
    // 未定价行可「去配价」；已下架行可编辑/上架
    expect(within(rowOf('hidden-unpriced')).getByRole('button', { name: '去配价' })).toBeTruthy();
    expect(within(rowOf('hidden-delisted')).getByRole('button', { name: '编辑价格' })).toBeTruthy();
    expect(within(rowOf('hidden-delisted')).getByRole('button', { name: '上架' })).toBeTruthy();
  });

  it('管理员且全部不可见：空态「暂无客户可见的模型」+ 一键显示全部', async () => {
    setAdmin();
    stubPricingApi({
      models: [{ model_name: 'only-unpriced', priced: false }],
      currencies: { USD: 1, CNY: 2.5 },
      user_billing_mode: 'token',
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('暂无客户可见的模型')).toBeTruthy());
    expect(screen.queryByText('only-unpriced')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '显示全部模型' }));
    await waitFor(() => expect(screen.getByText('only-unpriced')).toBeTruthy());
  });

  it('非管理员且后端只下发不可见行：防御过滤为空 →「暂无可展示的模型」，无操作按钮', async () => {
    stubPricingApi({
      models: [
        { model_name: 'only-unpriced', priced: false },
        { model_name: 'only-delisted', input_price: 1, output_price: 2, listed: false },
      ],
      currencies: { USD: 1, CNY: 2.5 },
      user_billing_mode: 'token',
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('暂无可展示的模型')).toBeTruthy());
    expect(screen.queryByText('only-unpriced')).toBeNull();
    expect(screen.queryByText('only-delisted')).toBeNull();
    expect(screen.queryByRole('button', { name: '显示全部模型' })).toBeNull();
    expect(screen.queryByRole('button', { name: '清除搜索与筛选' })).toBeNull();
  });

  it('免费模型：仍置顶、显示「免费」、无官方价徽标（客户视图过滤不改变展示规则）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('free-demo')).toBeTruthy());

    expect(modelOrder()[0]).toBe('free-demo');
    const row = rowOf('free-demo');
    expect(within(row).getByText('免费', { selector: '.mpg-free' })).toBeTruthy();
    expect(within(row).queryByText(/官方价/)).toBeNull();
  });

  it('embedded：隐藏自身 PageHeader（Keys tab 复用时宿主页已有标题）', async () => {
    stubPricingApi();
    renderPage({ embedded: true });
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    // 刷新入口保留（PageHeader 隐藏后按钮移到筛选行）
    expect(screen.getByRole('button', { name: '刷新' })).toBeTruthy();
    // 内容仍在：计数 + 表格
    expect(screen.getByText('共 4 个模型')).toBeTruthy();
  });
});

describe('ModelPricePage — 展示偏好持久化', () => {
  it('旧持久化 unit:1k 被忽略：币种生效，单位仍为每百万 Token', async () => {
    setAdmin();
    localStorage.setItem('mpg:display', JSON.stringify({ currency: 'USD', unit: '1k' }));
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    // USD 视图 2.5/2.5=1（每百万原口径，不再 ÷1000）
    const row = rowOf('gpt-4o-mini');
    expect(within(row).getByText('$1')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '按量价（$/百万 Token）' })).toBeTruthy();
    expect((screen.getByRole('combobox', { name: '货币' }) as HTMLSelectElement).value).toBe('USD');
  });

  it('非法持久化值回落 USD / 每百万 Token', async () => {
    setAdmin();
    localStorage.setItem('mpg:display', JSON.stringify({ currency: 'XXX', unit: 'bad' }));
    stubPricingApi();
    renderPage();
    await screen.findByText('gpt-4o-mini');
    expect((screen.getByRole('combobox', { name: '货币' }) as HTMLSelectElement).value).toBe('USD');
    expect(within(rowOf('gpt-4o-mini')).getByText('$1')).toBeTruthy();
    expect(JSON.parse(localStorage.getItem('mpg:display') ?? '{}')).toEqual({ currency: 'USD', unit: '1m' });
  });

  it('新访客默认看到 USD，沿用同一汇率、每百万 Token 和按次单位', async () => {
    setAdmin();
    localStorage.removeItem('mpg:display');
    stubPricingApi();
    renderPage();
    await screen.findByText('gpt-4o-mini');
    expect((screen.getByRole('combobox', { name: '货币' }) as HTMLSelectElement).value).toBe('USD');
    expect(screen.getByRole('columnheader', { name: '按量价（$/百万 Token）' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '按次价（$/次）' })).toBeTruthy();
    expect(within(rowOf('gpt-4o-mini')).getByText('$0.16')).toBeTruthy();
    expect(JSON.parse(localStorage.getItem('mpg:display') ?? '{}')).toEqual({ currency: 'USD', unit: '1m' });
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
  it('user_group_ratio=1：不显示倍率说明，只显示基准价（不双显）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    expect(screen.queryByText(/下表已按本组倍率换算实付价/)).toBeNull();
    // 倍率 1：价格就是基准价
    expect(within(rowOf('gpt-4o-mini')).getByText('¥2.5')).toBeTruthy();
  });

  it('user_group_ratio=2：显示倍率说明，价格换算为实付价（基准×2）', async () => {
    setAdmin();
    stubPricingApi({ ...PRICING_DATA, user_group_ratio: 2, user_group: 'vip' });
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    expect(screen.getByText(/下表已显示实付价。用户组「vip」倍率 ×2/)).toBeTruthy();
    const row = rowOf('gpt-4o-mini');
    // 输入 2.5×2=5；输出 10×2=20；缓存 1.25×2=2.5；按次价 0.4×2=0.8
    expect(within(row).getByText('¥5')).toBeTruthy();
    expect(within(row).getByText('¥20')).toBeTruthy();
    expect(within(row).getByText('¥2.5')).toBeTruthy();
    expect(within(row).getByText('¥0.8')).toBeTruthy();
    // 实付价小字标注
    expect(within(row).getByText('实付价 · vip ×2')).toBeTruthy();
  });

  it('旧后端缺 user_group_ratio：降级 ratio=1，不报错、只显示基准价', async () => {
    setAdmin();
    const legacy = { ...PRICING_DATA } as Record<string, unknown>;
    delete legacy.user_group_ratio;
    delete legacy.user_group;
    stubPricingApi(legacy);
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    expect(within(rowOf('gpt-4o-mini')).getByText('¥2.5')).toBeTruthy();
    expect(screen.queryByText(/下表已按本组倍率换算实付价/)).toBeNull();
  });

  it('点击模型名展开详情行：上下文长度 / 能力标签（本地化）/ 官方价对照', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'gpt-4o-mini' }));

    await waitFor(() => {
      expect(screen.getByText('上下文长度')).toBeTruthy();
      expect(screen.getByText('模型能力')).toBeTruthy();
      // PP-36：能力键本地化（tools → 工具调用），不再直出英文键
      expect(within(screen.getByText('模型能力').closest('tr')!).getByText('工具调用')).toBeTruthy();
      // PP-06：官方价数值对照（输入 ¥25 / 输出 ¥100 / 缓存 ¥12.5 + 折扣）
      expect(screen.getByText(/¥25 \/ 输出 ¥100 \/ 缓存 ¥12\.5/)).toBeTruthy();
      expect(screen.getByText(/本站实付约为官方价 1 折/)).toBeTruthy();
    });
    expect(screen.getByRole('button', { name: 'gpt-4o-mini' }).getAttribute('aria-expanded')).toBe('true');
  });

  it('官方价未登记：详情显示「未登记」', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('glm-4-plus')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'glm-4-plus' }));
    await waitFor(() => expect(screen.getByText('官方价')).toBeTruthy());
    expect(screen.getByText('未登记')).toBeTruthy();
  });

  it('接口失败：渲染错误提示条 + 行内重试按钮，不静默显示空表', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'pricing unavailable' }, 500));
    renderPage();
    expect((await screen.findByRole('alert')).textContent).toContain('价格加载失败，请稍后重试');
    expect(screen.queryByText('pricing unavailable')).toBeNull();
    expect(screen.queryByText('暂无可展示的模型')).toBeNull();
    stubPricingApi();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('gpt-4o-mini')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('已有价格刷新失败：保留原数值，但标出是上次加载的价格', async () => {
    stubPricingApi();
    renderPage();
    expect(await screen.findByText('gpt-4o-mini')).toBeTruthy();
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'pricing unavailable' }, 500));
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect((await screen.findByRole('alert')).textContent).toContain('当前显示上次加载的价格');
    expect(within(rowOf('gpt-4o-mini')).getByText('¥2.5')).toBeTruthy();
  });

  it('表头跟随货币，按量价每百万 Token 与每次价不混用', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    expect(screen.getByText('搜索和对比模型价格')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '按量价（¥/百万 Token）' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '按次价（¥/次）' })).toBeTruthy();

    fireEvent.change(screen.getByRole('combobox', { name: '货币' }), { target: { value: 'USD' } });
    expect(await screen.findByRole('columnheader', { name: '按量价（$/百万 Token）' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '按次价（$/次）' })).toBeTruthy();
  });
});

/**
 * 列宽/长名回归（价格页布局审计 2026-12）：
 * - 模型列不再用大百分比挤压定宽价格列：客户 28%、管理 27%、showAll 24%；
 * - 价格/按次/操作列保持定宽，表级 min-width 由 .mpg-table-simple(-4col) /
 *   .mpg-table-wide 提供（窄屏横滚，不压列）；
 * - 长名 ellipsis 之外仍保留两条完整名出口：span[title] + 展开详情行。
 */
describe('ModelPricePage — 列宽与长名布局（回归）', () => {
  const LONG_NAME = 'vendor/extremely-long-model-identifier-with-version-2026-12-04-abcdef';

  function mainTable(): HTMLElement {
    const table = document.querySelector('.mpg-table');
    expect(table).toBeTruthy();
    return table as HTMLElement;
  }

  /** colgroup 声明的列宽（jsdom 不做布局，只钉住声明值防回归）。 */
  function colWidths(table: HTMLElement): string[] {
    return Array.from(table.querySelectorAll('colgroup > col')).map(
      (col) => (col as HTMLElement).style.width,
    );
  }

  it('客户视图三列：模型 28% + 按量价 250px + 按次价 132px，无操作列', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const table = mainTable();
    expect(table.className).toContain('mpg-table-simple');
    expect(table.className).not.toContain('mpg-table-4col');
    expect(table.className).not.toContain('mpg-table-wide');
    expect(colWidths(table)).toEqual(['28%', '250px', '132px']);
    expect(screen.getByRole('columnheader', { name: '按量价（¥/百万 Token）' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '按次价（¥/次）' })).toBeTruthy();
    expect(screen.queryByRole('columnheader', { name: '操作' })).toBeNull();
  });

  it('管理员客户视图四列：模型 27% + 250px + 132px + 操作 120px（带 4col 下限类）', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const table = mainTable();
    expect(table.className).toContain('mpg-table-simple');
    expect(table.className).toContain('mpg-table-4col');
    expect(table.className).not.toContain('mpg-table-wide');
    expect(colWidths(table)).toEqual(['27%', '250px', '132px', '120px']);
    expect(screen.getByRole('columnheader', { name: '操作' })).toBeTruthy();
  });

  it('管理端 showAll 五列：模型 24% + 类型/按量/按次/操作定宽，表带 mpg-table-wide', async () => {
    setAdmin();
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());
    await enableShowAll();

    const table = mainTable();
    expect(table.className).toContain('mpg-table-wide');
    expect(table.className).not.toContain('mpg-table-simple');
    expect(colWidths(table)).toEqual(['24%', '92px', '250px', '132px', '200px']);
    expect(screen.getByRole('columnheader', { name: '计价类型' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '操作' })).toBeTruthy();
  });

  it('长名：title 保留完整名，展开详情显示完整名，官方价/已下架徽标不被挤掉', async () => {
    setAdmin();
    stubPricingApi({
      models: [
        {
          model_name: LONG_NAME,
          input_price: 2,
          output_price: 4,
          price_type: 'token',
          official_input_price: 20, // 2 / 20 = 1 折
          listed: false,
        },
      ],
      currencies: { USD: 1, CNY: 7.3 },
      user_billing_mode: 'token',
    });
    renderPage();
    await enableShowAll();
    await waitFor(() => expect(screen.getByText(LONG_NAME)).toBeTruthy());

    const name = document.querySelector('.mpg-model') as HTMLElement;
    expect(name.textContent).toBe(LONG_NAME);
    expect(name.getAttribute('title')).toBe(LONG_NAME);
    // 徽标保留真实节点与样式类（不被挤掉/截断的回归锚点）
    const row = rowOf(LONG_NAME);
    const deal = within(row).getByText('官方价 1 折');
    expect(deal.className).toContain('mpg-official-badge');
    expect(within(row).getByText('已下架').className).toContain('mpg-delisted-tag');

    // 展开详情：完整模型名第二个出口（长名不依赖 title 也可见）
    fireEvent.click(name.closest('button') as HTMLButtonElement);
    await waitFor(() => {
      const detail = document.querySelector('.mpg-detail-model');
      expect(detail).toBeTruthy();
      expect(detail?.textContent).toContain(LONG_NAME);
    });
  });
});

describe('ModelPricePage — 当前账户的费用试算', () => {
  async function openQuote(model = 'gpt-4o-mini') {
    fireEvent.click(await screen.findByRole('button', { name: '试算 ' + model }));
    return screen.findByRole('dialog', { name: '费用试算' });
  }
  const scenario = { model: 'gpt-4o-mini', input_tokens: 10000, output_tokens: 2000, group: 'default' };
  const quote = { currency: 'CNY', amount_cny: 0.041, quota: 41, billing_mode: 'token', basis: 'token' };
  const submit = () => fireEvent.click(screen.getByRole('button', { name: '计算预估费用' }));
  it('fills the localized token preset without requesting an estimate and preserves field editability', async () => {
    stubPricingApi();
    renderPage();
    const dialog = within(await openQuote());
    const presets = within(dialog.getByRole('group', { name: '常用 Token 量' }));
    expect(presets.getByRole('button', { name: '输入 10,000 / 输出 2,000 Token' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(presets.getByRole('button', { name: '输入 1,000 / 输出 500 Token' }));
    const input = dialog.getByLabelText('输入 Token 数') as HTMLInputElement;
    const output = dialog.getByLabelText('输出 Token 数') as HTMLInputElement;
    expect(input.value).toBe('1000');
    expect(output.value).toBe('500');
    fireEvent.change(output, { target: { value: '650' } });
    expect(output.value).toBe('650');
    expect(presets.getAllByRole('button', { pressed: false })).toHaveLength(3);
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/api/pricing/estimate'))).toBe(false);
  });

  it('sends the explicit scenario once on submit; never reuses the legacy estimate or display currency', async () => {
    localStorage.setItem('mpg:display', JSON.stringify({ currency: 'USD', unit: '1m' }));
    stubPricingApi();
    renderPage();
    const dialog = await openQuote();
    expect((within(dialog).getByLabelText('输入 Token 数') as HTMLInputElement).value).toBe('10000');
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/estimate'))).toBe(false);
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, data: {
      ...scenario, cost_cny: 888, cost_usd: 777, account_quote: quote,
    } }));
    submit();
    const result = await screen.findByTestId('account-quote-result');
    expect(result.textContent).toContain('¥0.041');
    expect(result.textContent).toContain('CNY');
    expect(result.textContent).not.toMatch(/888|777/);
    const calls = fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/pricing/estimate'));
    expect(calls).toHaveLength(1);
    expect(calls[0][1].method).toBe('POST');
    expect(JSON.parse(calls[0][1].body)).toEqual(scenario);
    fireEvent.change(within(dialog).getByLabelText('输入 Token 数'), { target: { value: '-2' } });
    expect(screen.queryByTestId('account-quote-result')).toBeNull();
    expect((screen.getByRole('button', { name: '计算预估费用' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('never labels a missing, malformed or cross-model quote as free, even when legacy cost is zero', async () => {
    stubPricingApi();
    renderPage();
    await openQuote();
    for (const data of [
      { ...scenario, cost_cny: 0 },
      { ...scenario, account_quote: { ...quote, amount_cny: null } },
      { ...scenario, model: 'another-model', account_quote: quote },
    ]) {
      fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, data }));
      submit();
      expect((await screen.findByRole('alert')).textContent).toContain('无法确认');
      expect(screen.queryByTestId('account-quote-result')).toBeNull();
    }
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, data: {
      ...scenario, account_quote: { ...quote, basis: 'free', quota: 0, amount_cny: 0 },
    } }));
    submit();
    expect((await screen.findByTestId('account-quote-result')).textContent).toContain('¥0');
  });
  it('clears failed requests and prevents a late estimate from appearing on the next model', async () => {
    stubPricingApi();
    renderPage();
    const dialog = await openQuote();
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'rare quote unavailable' }, 403));
    submit();
    expect((await within(dialog).findByRole('alert')).textContent).toContain('未能取得报价');
    let finish!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    submit();
    expect((await within(dialog).findByRole('status')).textContent).toContain('正在获取');
    const signal = fetchMock.mock.calls[fetchMock.mock.calls.length - 1][1].signal as AbortSignal;
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    expect(signal.aborted).toBe(true);
    const next = await openQuote('glm-4-plus');
    await act(async () => { finish(jsonResponse({ success: true, data: { ...scenario, account_quote: quote } })); });
    expect(within(next).queryByTestId('account-quote-result')).toBeNull();
    expect(within(next).queryByRole('status')).toBeNull();
  });
  it('filters by capabilities in the visible catalog and clears the active filter', async () => {
    stubPricingApi();
    renderPage();
    await screen.findByText('gpt-4o-mini');
    showPricingFilters();
    fireEvent.change(screen.getByRole('combobox', { name: '模型能力' }), { target: { value: 'tools' } });
    expect(modelOrder()).toEqual(['gpt-4o-mini']);
    fireEvent.click(screen.getByRole('button', { name: '清除搜索与筛选' }));
    expect(modelOrder()).toHaveLength(4);
  });
});

it('offers exact-model onboarding only for a supported chat model and copies the ID without requests', async () => {
  const model = "vendor/chat model?&'";
  const image = 'image-special';
  stubPricingApi({ ...PRICING_DATA, models: [
    { model_name: model, price_type: 'token', input_price: 1, capabilities: ['chat'] },
    { model_name: image, price_type: 'count', input_price: 1, capabilities: ['chat', 'image'] },
  ] });
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: model }));
    const href = screen.getByRole('link', { name: '查看调用示例' }).getAttribute('href') ?? '';
    const target = new URL(href, window.location.origin);
    expect(target.pathname).toBe('/keys');
    expect(Array.from(target.searchParams.entries())).toEqual([['model', model]]);
    const trial = new URL(screen.getByRole('link', { name: '试用此模型' }).getAttribute('href') ?? '', window.location.origin);
    expect(trial.pathname).toBe('/chat');
    expect(Array.from(trial.searchParams.entries())).toEqual([['try_model', model]]);
    const pricing = new URL(screen.getByRole('link', { name: '模型定价链接' }).getAttribute('href') ?? '', window.location.origin);
    expect(pricing.pathname).toBe('/pricing');
    expect(Array.from(pricing.searchParams.entries())).toEqual([['model', model]]);
    const usage = new URL(screen.getByRole('link', { name: '查看我的用量' }).getAttribute('href') ?? '', window.location.origin);
    expect(usage.pathname).toBe('/logs');
    expect(Array.from(usage.searchParams.entries())).toEqual([['model', model]]);
    fireEvent.click(screen.getByRole('button', { name: '复制模型 ID' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(model));
    fireEvent.click(screen.getByRole('button', { name: image }));
    expect(screen.queryByRole('link', { name: '查看调用示例' })).toBeNull();
    expect(screen.queryByRole('link', { name: '试用此模型' })).toBeNull();
    expect(screen.getByRole('link', { name: '查看适用的 API 接口' }).getAttribute('href')).toBe('/keys?tab=api');
    expect(screen.getByRole('link', { name: '查看我的用量' }).getAttribute('href')).toBe('/logs?model=image-special');
    expect(fetchMock.mock.calls.every(([url]) => String(url).endsWith('/api/pricing/public'))).toBe(true);
  } finally {
    if (original) Object.defineProperty(navigator, 'clipboard', original);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
});

describe('单条销售定价影响预览', () => {
  it('shows exact base terms without exchange/group conversion and never writes while previewing', async () => {
    setAdmin();
    localStorage.setItem('mpg:display', JSON.stringify({ currency: 'USD' }));
    stubPricingApi({ ...PRICING_DATA, user_group_ratio: 4 });
    renderPage();
    await screen.findByText('gpt-4o-mini');
    fireEvent.click(within(rowOf('gpt-4o-mini')).getByRole('button', { name: '编辑价格' }));
    const preview = within(screen.getByRole('region', { name: '保存前核对售价' }));
    expect(preview.getByText(/未核实渠道与用户组范围。/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('模型倍率（缺省 1.0）'), { target: { value: '0' } });
    expect(preview.getByText('暂无基础售价变更。')).toBeTruthy();
    expect(preview.getByText(/未覆盖 → ×0/)).toBeTruthy();

    const input = screen.getByLabelText('输入价格（元 / 百万 Token）');
    fireEvent.change(input, { target: { value: '3' } });
    expect(preview.getByText(/输入 CNY 2.5 \/ 百万 Token/)).toBeTruthy();
    expect(preview.getByText(/输入 CNY 3 \/ 百万 Token/)).toBeTruthy();
    expect(lastPriceUpsertBody()).toBeUndefined();
    fireEvent.change(input, { target: { value: '-1' } });
    expect(preview.getByText('填写有效价格后可预览。')).toBeTruthy();
    expect(preview.queryByText('新值')).toBeNull();
    expect(lastPriceUpsertBody()).toBeUndefined();
  });
});

it('omits the personal usage link in admin customer-style preview', async () => {
  setAdmin();
  stubPricingApi();
  renderPage();
  fireEvent.click(await screen.findByRole('button', { name: 'gpt-4o-mini' }));
  expect(screen.getByRole('button', { name: '复制模型 ID' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: '查看我的用量' })).toBeNull();
  expect(screen.queryByRole('link', { name: '模型定价链接' })).toBeNull();
});

it('quotes the same explicit scenario for selected models, renders partial results and invalidates stale requests', async () => {
  stubPricingApi();
  renderPage();
  fireEvent.click(await screen.findByRole('checkbox', { name: '对比 gpt-4o-mini' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '对比 glm-4-plus' }));
  fireEvent.click(screen.getByRole('button', { name: /对比已选/ }));
  fireEvent.click(screen.getByRole('button', { name: '对比试算' }));
  const dialog = within(await screen.findByRole('dialog', { name: '对比试算' }));
  const quoteCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/pricing/estimate'));
  expect(quoteCalls()).toHaveLength(0);
  const quoteResponse = (model: string) => jsonResponse({ success: true, data: {
    model, input_tokens: 10000, output_tokens: 2000, group: 'default', cost_usd: 99,
    account_quote: { currency: 'CNY', amount_cny: 0.041, quota: 41, billing_mode: 'token', basis: 'token' },
  } });
  fetchMock.mockImplementationOnce(async (_url, init: RequestInit) => {
    const data = JSON.parse(init.body as string);
    return data.model === 'gpt-4o-mini' ? quoteResponse(data.model) : jsonResponse({ error: 'gone' }, 403);
  }).mockImplementationOnce(async (_url, init: RequestInit) => {
    const data = JSON.parse(init.body as string);
    return data.model === 'gpt-4o-mini' ? quoteResponse(data.model) : jsonResponse({ error: 'gone' }, 403);
  });
  fireEvent.click(dialog.getByRole('button', { name: '计算预估费用' }));
  expect((await dialog.findByTestId('account-quote-result')).closest('.mpg-quote-comparison-item')?.textContent)
    .toContain('gpt-4o-mini');
  expect((await dialog.findByRole('alert')).closest('.mpg-quote-comparison-item')?.textContent)
    .toContain('glm-4-plus');
  expect(quoteCalls().map(([, options]) => JSON.parse(options.body)).sort((a, b) => a.model.localeCompare(b.model))).toEqual(
    ['glm-4-plus', 'gpt-4o-mini'].map(model => ({ model, input_tokens: 10000, output_tokens: 2000, group: 'default' })),
  );
  const finished: Array<(response: Response) => void> = [];
  const pending = () => new Promise<Response>(resolve => { finished.push(resolve); });
  fetchMock.mockImplementationOnce(pending).mockImplementationOnce(pending);
  fireEvent.click(dialog.getByRole('button', { name: '计算预估费用' }));
  const presets = within(dialog.getByRole('group', { name: '常用 Token 量' }));
  fireEvent.click(presets.getByRole('button', { name: '输入 10,000 / 输出 2,000 Token' }));
  expect(quoteCalls().slice(-2).every(([, options]) => !options.signal.aborted)).toBe(true);
  fireEvent.click(presets.getByRole('button', { name: '输入 50,000 / 输出 10,000 Token' }));
  expect(quoteCalls()).toHaveLength(4);
  expect((dialog.getByLabelText('输入 Token 数') as HTMLInputElement).value).toBe('50000');
  expect(quoteCalls().slice(-2).every(([, options]) => options.signal.aborted)).toBe(true);
  await act(async () => { finished.forEach(resolve => resolve(quoteResponse('gpt-4o-mini'))); });
  expect(dialog.queryByTestId('account-quote-result')).toBeNull();
  expect(dialog.queryByRole('alert')).toBeNull();
});
