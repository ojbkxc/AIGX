/**
 * ModelPricePage 单测 —— 守卫客户价格页的三条判据：
 *
 * 1. **价格换算**：后端给的是 USD / 每 1K token 基准价，界面必须
 *    - 单位换算：每 1K → 每 1M（× 1000），1M 下 0.0025 必须显示成 2.5；
 *    - 货币换算：USD 价 × 汇率（CNY 7.2 → ¥0.018），且货币切换不重新请求
 *      （整份快照一次拉取，换算纯前端做）。
 * 2. **price_type 三态口径**：token 显示输入/输出/缓存单价；count 的
 *    输入价是「每次」价、输出/缓存不参与计费显示 —；free 三个价格列
 *    统一显示「免费」而不是 0。
 * 3. **空态**：后端返回空清单时走 ListPage 空态（「暂无可展示的模型」），
 *    搜索无命中显示「无匹配结果」。
 *
 * 接口按 request 层真实路径打桩（`/api/pricing/public`，信封 { success, data }），
 * 语言钉死 zh（jsdom 的 navigator 是 en-US，不钉文案会随环境漂移）。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from 'i18next';
import ModelPricePage, {
  priceTypeOf,
  unitScale,
  toDisplayPrice,
} from './ModelPricePage';
// 等待 i18nReady：模块顶层 import 会异步 init + 按 initialLang 加载语言包。
// jsdom 的 navigator 是 en-US，若 beforeEach 的 changeLanguage('zh') 抢在
// i18nReady 完成前执行，会被其后续的 changeLanguage(initialLang=en) 覆盖，
// 偶发渲染成英文（完整跑时「切换 1M」用例命中）。先等初始化收敛再切语言。
import { i18nReady } from '../i18n';

/** 每个用例独立 QueryClient（retry=false 让失败即时可见） */
function renderPage(): ReturnType<typeof render> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ModelPricePage />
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

/** 标准打桩数据：token / count / free 三态各一，含缓存价与汇率。 */
const PRICING_DATA = {
  models: [
    {
      model_name: 'gpt-4o-mini',
      input_price: 0.0025,
      output_price: 0.01,
      cache_price: 0.00125,
      price_type: 'token',
      owned_by: 'openai',
      capabilities: ['tools'],
      context_length: 128000,
    },
    {
      model_name: 'gpt-image-1',
      input_price: 0.05,
      price_type: 'count',
      owned_by: 'openai',
    },
    {
      model_name: 'free-demo',
      input_price: 0,
      output_price: 0,
      price_type: 'free',
      owned_by: 'aigx',
    },
  ],
  currencies: { USD: 1, CNY: 7.2 },
  group_ratio: { default: 1, vip: 2 },
};

let fetchMock: ReturnType<typeof vi.fn>;

function stubPricingApi(data: unknown = PRICING_DATA): void {
  fetchMock.mockImplementation(async (url: string) => {
    if (String(url).includes('/api/pricing/public')) {
      return jsonResponse({ success: true, data });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
}

/** 取某模型所在数据行（模型名只在表格里出现一次，可安全定位）。 */
function rowOf(model: string): HTMLElement {
  const node = screen.getByText(model).closest('tr');
  expect(node).toBeTruthy();
  return node as HTMLElement;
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

describe('ModelPricePage — 价格换算', () => {
  it('纯函数：1k 原样、1M ×1000、货币 ×汇率、缺价返回 null', () => {
    expect(unitScale('1k')).toBe(1);
    expect(unitScale('1m')).toBe(1000);
    expect(toDisplayPrice(0.0025, 1, '1k')).toBe(0.0025);
    expect(toDisplayPrice(0.0025, 1, '1m')).toBe(2.5);
    expect(toDisplayPrice(0.0025, 7.2, '1k')).toBeCloseTo(0.018, 12);
    expect(toDisplayPrice(null, 1, '1k')).toBeNull();
    expect(toDisplayPrice(undefined, 1, '1k')).toBeNull();
  });

  it('纯函数：price_type 归一（未知/缺省按 token）', () => {
    expect(priceTypeOf('token')).toBe('token');
    expect(priceTypeOf('count')).toBe('count');
    expect(priceTypeOf('free')).toBe('free');
    expect(priceTypeOf(undefined)).toBe('token');
    expect(priceTypeOf('')).toBe('token');
  });

  it('1k 口径：token 模型输入/输出/缓存均按每 1K 展示（USD 默认）', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const row = rowOf('gpt-4o-mini');
    expect(within(row).getByText('$0.0025')).toBeTruthy();
    expect(within(row).getByText('$0.01')).toBeTruthy();
    expect(within(row).getByText('$0.00125')).toBeTruthy();
    // 单位标注：每 1K Token
    expect(within(row).getAllByText('每 1K Token')).toHaveLength(3);
  });

  it('切换 1M：数值 ×1000，不重新请求接口', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '每 1M' }));

    await waitFor(() => {
      const row = rowOf('gpt-4o-mini');
      expect(within(row).getByText('$2.5')).toBeTruthy();
      expect(within(row).getByText('$10')).toBeTruthy();
      expect(within(row).getByText('$1.25')).toBeTruthy();
    });
    // 单位标注切换为每 1M Token，且全程只请求了一次
    expect(screen.getAllByText('每 1M Token').length).toBeGreaterThanOrEqual(3);
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes('/api/pricing/public'))).toHaveLength(1);
  });

  it('货币换算：切到 CNY 后 USD 价 × 7.2（¥0.018），不重新请求', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.change(screen.getByRole('combobox', { name: '货币' }), { target: { value: 'CNY' } });

    await waitFor(() => {
      const row = rowOf('gpt-4o-mini');
      expect(within(row).getByText('¥0.018')).toBeTruthy();
    });
    // 0.0025 × 7.2 = 0.018；输出 0.01 × 7.2 = 0.072；缓存 0.00125 × 7.2 = 0.009
    const row = rowOf('gpt-4o-mini');
    expect(within(row).getByText('¥0.072')).toBeTruthy();
    expect(within(row).getByText('¥0.009')).toBeTruthy();
    // 货币切换不重新拉取（换算纯前端）
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes('/api/pricing/public'))).toHaveLength(1);
  });
});

describe('ModelPricePage — price_type 展示', () => {
  it('token：输入/输出/缓存三列均展示单价与单位', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const row = rowOf('gpt-4o-mini');
    expect(within(row).getByText('按 Token 计价')).toBeTruthy();
    expect(within(row).getByText('$0.0025')).toBeTruthy();
    expect(within(row).getByText('$0.01')).toBeTruthy();
    expect(within(row).getByText('$0.00125')).toBeTruthy();
  });

  it('count：输入价是每次价（标注「每次」），输出/缓存显示 —', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-image-1')).toBeTruthy());

    const row = rowOf('gpt-image-1');
    expect(within(row).getByText('按次')).toBeTruthy();
    expect(within(row).getByText('$0.05')).toBeTruthy();
    expect(within(row).getByText('每次')).toBeTruthy();
    // 按次时输出价与缓存价不参与计费，不展示数值
    const dashes = within(row).getAllByText('—');
    expect(dashes.length).toBeGreaterThanOrEqual(2);
    expect(within(row).queryByText('$0.01')).toBeNull();
  });

  it('free：三个价格列统一显示「免费」，绝不显示 0', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('free-demo')).toBeTruthy());

    const row = rowOf('free-demo');
    // 类型徽章 + 输入/输出/缓存三个价格单元格 = 4 处「免费」
    expect(within(row).getAllByText('免费')).toHaveLength(4);
    expect(within(row).queryByText('$0')).toBeNull();
  });

  it('筛选：按计价类型过滤（按次只留 count 模型）', async () => {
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
});

describe('ModelPricePage — 排序与详情', () => {
  it('点击输入价表头：按输入价降序排列，缺价恒排最后', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.click(screen.getByRole('columnheader', { name: /输入价/ }));

    await waitFor(() => {
      const modelRows = screen.getAllByText(/gpt-4o-mini|gpt-image-1|free-demo/).map((n) =>
        n.closest('tr') as HTMLElement,
      );
      const order = modelRows.map((r) => r.textContent ?? '');
      // 0.05（gpt-image-1）> 0.0025（gpt-4o-mini）；free 输入价 0 排最后
      expect(order[0]).toContain('gpt-image-1');
      expect(order[1]).toContain('gpt-4o-mini');
      expect(order[2]).toContain('free-demo');
    });
  });

  it('点击模型名展开详情行：展示上下文长度与能力标签', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /gpt-4o-mini/ }));

    await waitFor(() => {
      expect(screen.getByText('上下文长度')).toBeTruthy();
      expect(screen.getByText('模型能力')).toBeTruthy();
      expect(screen.getByText('tools')).toBeTruthy();
    });
  });
});

describe('ModelPricePage — 空态', () => {
  it('后端清单为空：渲染「暂无可展示的模型」空态', async () => {
    stubPricingApi({ models: [], currencies: { USD: 1 }, group_ratio: {} });
    renderPage();
    await waitFor(() => expect(screen.getByText('暂无可展示的模型')).toBeTruthy());
    expect(screen.queryByText('gpt-4o-mini')).toBeNull();
  });

  it('搜索无命中：渲染「无匹配结果」空态', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.change(screen.getByRole('textbox', { name: '搜索模型' }), {
      target: { value: '不存在的模型' },
    });

    await waitFor(() => expect(screen.getByText('无匹配结果')).toBeTruthy());
    expect(screen.queryByText('gpt-4o-mini')).toBeNull();
  });

  it('接口失败：渲染错误提示条，不静默显示空表', async () => {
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
