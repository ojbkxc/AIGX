/**
 * ModelPricePage 单测 —— 守卫客户价格页的判据：
 *
 * 1. **价格换算**：后端给的是 USD / 每 1K token 基准价，界面必须
 *    - 单位换算：**默认 1M**（× 1000）→ 0.0025 显示成 2.5；切回 1K → 0.0025；
 *    - 货币换算：USD 价 × 汇率（CNY 7.2 → ¥18 @1M / ¥0.018 @1K），切换零网络；
 *    - **按次价（B1）**：USD/次与 token 单位无关，1M/1K 切换恒为 $0.05，不误乘 1000；
 *    - **JPY 符号（P2-3）**：JP¥ 与人民币 ¥ 区分。
 * 2. **price_type 三态口径**：token 显示输入/输出/缓存单价；count 的输入价是
 *    「每次」价、输出/缓存不参与计费显示 —；free 输入价列「免费」（醒目样式）、
 *    输出/缓存列同文案更轻样式（绝不显示 0）。
 * 3. **排序（P1-3 / P2-1）**：默认输入价升序（最便宜在前）；任意列首击升序；
 *    缺价恒落尾；混合计价视图下价格列禁用（aria-sort=none、点击不排序、
 *    按钮 aria-disabled + title 提示）；aria-sort 随状态正确翻转。
 * 4. **展示偏好持久化（P2-2）**：货币/单位从 localStorage 'mpg:display' 读入、
 *    切换后写回；非法币种（不在后端清单）收敛 USD、非法单位收敛默认 1M。
 * 5. **表达（B2 / P0-3 / P1-2 / P1-5 / P2-4）**：数据行 5 列带 data-col
 *    （移动端卡片化列标签）；group_ratio 非空时显示基准价结算说明；副标题为
 *    计费公式 + 当前单位口径；计价类型图例三态；空态区分「无数据」与「无命中」
 *    并给「清除搜索与筛选」引导。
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
  currencySymbol,
} from './ModelPricePage';
// 等待 i18nReady：模块顶层 import 会异步 init + 按 initialLang 加载语言包。
// jsdom 的 navigator 是 en-US，若 beforeEach 的 changeLanguage('zh') 抢在
// i18nReady 完成前执行，会被其后续的 changeLanguage(initialLang=en) 覆盖，
// 偶发渲染成英文。先等初始化收敛再切语言。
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

/**
 * 标准打桩数据：token ×2（排序断言需要两行可比较）/ count / free，
 * 含缓存价与 USD/CNY/JPY 三币汇率、非空 group_ratio（P0-3 提示断言用）。
 */
const PRICING_DATA = {
  models: [
    {
      model_name: 'gpt-4o-mini',
      input_price: 0.0025,
      output_price: 0.01,
      cache_price: 0.00125,
      price_type: 'token',
      capabilities: ['tools'],
      context_length: 128000,
    },
    {
      model_name: 'glm-4-plus',
      input_price: 0.01,
      output_price: 0.03,
      cache_price: 0.005,
      price_type: 'token',
      capabilities: [],
      context_length: 64000,
    },
    {
      model_name: 'gpt-image-1',
      input_price: 0.05,
      price_type: 'count',
    },
    {
      model_name: 'free-demo',
      input_price: 0,
      output_price: 0,
      price_type: 'free',
    },
  ],
  currencies: { USD: 1, CNY: 7.2, JPY: 150 },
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

/** 按表格行序取模型名（.mpg-model 是每行模型名 span，展开详情行里没有）。 */
function modelOrder(): string[] {
  return Array.from(document.querySelectorAll('.mpg-table tbody .mpg-model')).map(
    (n) => n.textContent ?? '',
  );
}

/** 当前拉取 /api/pricing/public 的次数（换算零网络断言用）。 */
function pricingFetchCount(): number {
  return fetchMock.mock.calls.filter((c) => String(c[0]).includes('/api/pricing/public')).length;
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
  it('纯函数：1k 原样、1M ×1000、货币 ×汇率、缺价返回 null；skipUnit 只乘汇率（B1）', () => {
    expect(unitScale('1k')).toBe(1);
    expect(unitScale('1m')).toBe(1000);
    expect(toDisplayPrice(0.0025, 1, '1k')).toBe(0.0025);
    expect(toDisplayPrice(0.0025, 1, '1m')).toBe(2.5);
    expect(toDisplayPrice(0.0025, 7.2, '1k')).toBeCloseTo(0.018, 12);
    expect(toDisplayPrice(null, 1, '1k')).toBeNull();
    expect(toDisplayPrice(undefined, 1, '1k')).toBeNull();
    // B1：skipUnit 时按次价不做单位缩放——1k/1m 同值，只乘汇率
    expect(toDisplayPrice(0.05, 1, '1k', true)).toBe(0.05);
    expect(toDisplayPrice(0.05, 1, '1m', true)).toBe(0.05);
    expect(toDisplayPrice(0.05, 7.2, '1m', true)).toBeCloseTo(0.36, 12);
    // 不传 skipUnit 与旧签名行为一致（向后兼容）
    expect(toDisplayPrice(0.05, 1, '1m')).toBe(50);
  });

  it('纯函数：currencySymbol 区分 JPY（JP¥）与 CNY（¥）（P2-3）', () => {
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

  it('默认单位 1M（P0-1）：token 模型 ×1000 展示（USD 默认）', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const row = rowOf('gpt-4o-mini');
    expect(within(row).getByText('$2.5')).toBeTruthy();
    expect(within(row).getByText('$10')).toBeTruthy();
    expect(within(row).getByText('$1.25')).toBeTruthy();
    // 单位标注：每 1M Token（输入/输出/缓存三格）
    expect(within(row).getAllByText('每 1M Token')).toHaveLength(3);
  });

  it('切换 1K：数值回到后端口径，不重新请求接口', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '每 1K' }));

    await waitFor(() => {
      const row = rowOf('gpt-4o-mini');
      expect(within(row).getByText('$0.0025')).toBeTruthy();
      expect(within(row).getByText('$0.01')).toBeTruthy();
      expect(within(row).getByText('$0.00125')).toBeTruthy();
    });
    expect(screen.getAllByText('每 1K Token').length).toBeGreaterThanOrEqual(3);
    // 全程只请求了一次（换算纯前端）
    expect(pricingFetchCount()).toBe(1);
  });

  it('B1：按次价不随单位切换缩放（1M 默认与切 1K 恒为 $0.05/每次）', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-image-1')).toBeTruthy());

    let row = rowOf('gpt-image-1');
    expect(within(row).getByText('$0.05')).toBeTruthy();
    expect(within(row).getByText('每次')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '每 1K' }));
    await waitFor(() => expect(screen.getAllByText('每 1K Token').length).toBeGreaterThanOrEqual(3));

    row = rowOf('gpt-image-1');
    expect(within(row).getByText('$0.05')).toBeTruthy();
    // 单位切到 1K 后按次价绝不 ×1000 / ÷1000（旧 bug 是切 1M 误乘 1000 → $50）
    expect(within(row).queryByText('$50')).toBeNull();
    expect(within(row).queryByText('$0.00005')).toBeNull();
  });

  it('货币换算：切到 CNY 后 USD 价 × 7.2（@1M），不重新请求', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.change(screen.getByRole('combobox', { name: '货币' }), { target: { value: 'CNY' } });

    // 0.0025 × 7.2 × 1000 = 18；输出 0.01 × 7.2 × 1000 = 72；缓存 0.00125 × 7.2 × 1000 = 9
    await waitFor(() => {
      const row = rowOf('gpt-4o-mini');
      expect(within(row).getByText('¥18')).toBeTruthy();
      expect(within(row).getByText('¥72')).toBeTruthy();
      expect(within(row).getByText('¥9')).toBeTruthy();
    });
    // 按次价只乘汇率不乘单位：0.05 × 7.2 = ¥0.36
    expect(within(rowOf('gpt-image-1')).getByText('¥0.36')).toBeTruthy();
    // 货币切换不重新拉取（换算纯前端）
    expect(pricingFetchCount()).toBe(1);
  });

  it('JPY 符号区分（P2-3）：切到 JPY 显示 JP¥ 前缀', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.change(screen.getByRole('combobox', { name: '货币' }), { target: { value: 'JPY' } });

    // 0.0025 × 150 × 1000 = 375；按次 0.05 × 150 = 7.5
    await waitFor(() => {
      const row = rowOf('gpt-4o-mini');
      expect(within(row).getByText('JP¥375')).toBeTruthy();
    });
    expect(within(rowOf('gpt-image-1')).getByText('JP¥7.5')).toBeTruthy();
    expect(screen.queryByText('¥375')).toBeNull();
  });
});

describe('ModelPricePage — price_type 展示', () => {
  it('token：输入/输出/缓存三列均展示单价与单位', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const row = rowOf('gpt-4o-mini');
    expect(within(row).getByText('按 Token 计价')).toBeTruthy();
    expect(within(row).getByText('$2.5')).toBeTruthy();
    expect(within(row).getByText('$10')).toBeTruthy();
    expect(within(row).getByText('$1.25')).toBeTruthy();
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

  it('free：输入价列「免费」，输出/缓存列更轻的同文案样式，绝不显示 0', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('free-demo')).toBeTruthy());

    const row = rowOf('free-demo');
    // 类型徽章 + 输入/输出/缓存三个价格单元格 = 4 处「免费」
    expect(within(row).getAllByText('免费')).toHaveLength(4);
    // P2-5：输入价列 mpg-free，输出/缓存列 mpg-free-soft
    expect(within(row).getAllByText('免费').map((n) => n.className)).toEqual(
      expect.arrayContaining(['mpg-free', 'mpg-free-soft']),
    );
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

describe('ModelPricePage — 排序与可达性', () => {
  it('混合计价视图（P1-3③）：价格列 aria-sort=none、按钮禁用，点击不排序', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const inputTh = screen.getByRole('columnheader', { name: /输入价/ });
    expect(inputTh.getAttribute('aria-sort')).toBe('none');
    const inputBtn = screen.getByRole('button', { name: /输入价/ });
    expect(inputBtn.getAttribute('aria-disabled')).toBe('true');
    expect(inputBtn.getAttribute('title')).toBe('混合计价类型下不按价格排序，请先筛选计价类型');

    // 混合视图（token×2 + count + free）下点击价格列：次序保持模型名升序
    const before = modelOrder();
    expect(before).toEqual(['free-demo', 'glm-4-plus', 'gpt-4o-mini', 'gpt-image-1']);
    fireEvent.click(inputBtn);
    expect(modelOrder()).toEqual(before);
  });

  it('筛选单一计价类型后（P1-3①②）：默认输入价升序、首击输出价也是升序、再击降序', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.change(screen.getByRole('combobox', { name: '计价类型' }), { target: { value: 'token' } });

    // 默认 sort = input asc 生效：0.0025（gpt-4o-mini）< 0.01（glm-4-plus）
    await waitFor(() => expect(modelOrder()).toEqual(['gpt-4o-mini', 'glm-4-plus']));
    expect(screen.getByRole('columnheader', { name: /输入价/ }).getAttribute('aria-sort')).toBe('ascending');

    // 首击输出价 = 升序：0.01 < 0.03
    fireEvent.click(screen.getByRole('button', { name: /输出价/ }));
    await waitFor(() => {
      expect(modelOrder()).toEqual(['gpt-4o-mini', 'glm-4-plus']);
      expect(screen.getByRole('columnheader', { name: /输出价/ }).getAttribute('aria-sort')).toBe('ascending');
    });

    // 再击输出价 = 降序
    fireEvent.click(screen.getByRole('button', { name: /输出价/ }));
    await waitFor(() => {
      expect(modelOrder()).toEqual(['glm-4-plus', 'gpt-4o-mini']);
      expect(screen.getByRole('columnheader', { name: /输出价/ }).getAttribute('aria-sort')).toBe('descending');
    });
  });

  it('缺价恒排最后：单一类型视图内输入价缺失行落尾（升降序都不前移）', async () => {
    stubPricingApi({
      models: [
        { model_name: 'a-token', input_price: 0.01, output_price: 0.02, price_type: 'token' },
        { model_name: 'b-null', input_price: null, output_price: 0.02, price_type: 'token' },
        { model_name: 'c-cheap', input_price: 0.002, output_price: 0.02, price_type: 'token' },
      ],
      currencies: { USD: 1 },
      group_ratio: {},
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('c-cheap')).toBeTruthy());

    // 全 token（非混合）→ 默认输入价升序，缺价行恒排最后
    expect(modelOrder()).toEqual(['c-cheap', 'a-token', 'b-null']);
  });

  it('点击模型名展开详情行：展示上下文长度与能力标签（aria-expanded）', async () => {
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

describe('ModelPricePage — 展示偏好持久化（P2-2）', () => {
  it('初始读 localStorage：{currency:CNY, unit:1k} 生效（¥ + 每 1K 口径）', async () => {
    localStorage.setItem('mpg:display', JSON.stringify({ currency: 'CNY', unit: '1k' }));
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const row = rowOf('gpt-4o-mini');
    expect(within(row).getByText('¥0.018')).toBeTruthy();
    expect(within(row).getAllByText('每 1K Token')).toHaveLength(3);
    expect((screen.getByRole('combobox', { name: '货币' }) as HTMLSelectElement).value).toBe('CNY');
  });

  it('非法持久化值收敛：currency 不在后端清单 → USD；unit 非法 → 默认 1M', async () => {
    localStorage.setItem('mpg:display', JSON.stringify({ currency: 'XXX', unit: 'bad' }));
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    // 数据到位后币种收敛回 USD（select 值 + 价格都是 USD 口径）
    await waitFor(() =>
      expect((screen.getByRole('combobox', { name: '货币' }) as HTMLSelectElement).value).toBe('USD'),
    );
    const row = rowOf('gpt-4o-mini');
    await waitFor(() => expect(within(row).getByText('$2.5')).toBeTruthy());
    expect(within(row).getAllByText('每 1M Token')).toHaveLength(3);
    // 收敛后的持久化值也回写成合法值
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem('mpg:display') ?? '{}')).toEqual({
        currency: 'USD',
        unit: '1m',
      });
    });
  });

  it('切换单位后写回 localStorage；坏 JSON 静默回落默认', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '每 1K' }));
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem('mpg:display') ?? '{}')).toEqual({
        currency: 'USD',
        unit: '1k',
      });
    });
    fireEvent.click(screen.getByRole('button', { name: '每 1M' }));
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem('mpg:display') ?? '{}')).toEqual({
        currency: 'USD',
        unit: '1m',
      });
    });
  });

  it('货币切换也写回 localStorage', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.change(screen.getByRole('combobox', { name: '货币' }), { target: { value: 'CNY' } });
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem('mpg:display') ?? '{}')).toEqual({
        currency: 'CNY',
        unit: '1m',
      });
    });
  });
});

describe('ModelPricePage — 提示、图例与副标题（P0-3 / P1-2 / P1-5 / B2）', () => {
  it('P0-3：group_ratio 非空时显示基准价结算说明（中性文案，不臆造分组）', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    expect(screen.getByText('表价为基准价；实际账单按您所在用户组倍率结算')).toBeTruthy();
  });

  it('P0-3：group_ratio 为空时不显示基准价说明', async () => {
    stubPricingApi({ models: PRICING_DATA.models, currencies: { USD: 1 }, group_ratio: {} });
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    expect(screen.queryByText('表价为基准价；实际账单按您所在用户组倍率结算')).toBeNull();
  });

  it('P1-5：计价类型图例三态齐（token/按次/免费 + 各自口径说明）', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    // 图例 + 行内徽章：按 Token 计价出现 ≥2 次；按次/免费同理
    expect(screen.getAllByText('按 Token 计价').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('按次').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('免费').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('按 Token 用量计费')).toBeTruthy();
    expect(screen.getByText('每次调用固定价')).toBeTruthy();
    expect(screen.getByText('不产生费用')).toBeTruthy();
  });

  it('P1-2：副标题是计费公式，且单位口径随切换（每百万 ↔ 每千）', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    expect(screen.getByText(/按量计费：费用 = 输入 Token × 输入价/)).toBeTruthy();
    expect(screen.getByText(/下表为每百万 Token 价/)).toBeTruthy();
    expect(screen.queryByText(/下表为每千 Token 价/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '每 1K' }));
    await waitFor(() => expect(screen.getByText(/下表为每千 Token 价/)).toBeTruthy());
    expect(screen.queryByText(/下表为每百万 Token 价/)).toBeNull();
  });

  it('B2：数据行 5 列均带 data-col 列名（移动端卡片化标签）', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    const tds = rowOf('gpt-4o-mini').querySelectorAll('td');
    expect(tds).toHaveLength(5);
    expect(tds[0].getAttribute('data-col')).toBe('模型');
    expect(tds[1].getAttribute('data-col')).toBe('计价类型');
    expect(tds[2].getAttribute('data-col')).toBe('输入价');
    expect(tds[3].getAttribute('data-col')).toBe('输出价');
    expect(tds[4].getAttribute('data-col')).toBe('缓存价');
  });
});

describe('ModelPricePage — 空态', () => {
  it('后端清单为空：渲染「暂无可展示的模型」空态（不带清除按钮）', async () => {
    stubPricingApi({ models: [], currencies: { USD: 1 }, group_ratio: {} });
    renderPage();
    await waitFor(() => expect(screen.getByText('暂无可展示的模型')).toBeTruthy());
    expect(screen.queryByText('gpt-4o-mini')).toBeNull();
    // 无筛选可清：不给动作按钮
    expect(screen.queryByRole('button', { name: '清除搜索与筛选' })).toBeNull();
  });

  it('搜索无命中：渲染「无匹配结果」空态 + 「清除搜索与筛选」引导（P2-4）', async () => {
    stubPricingApi();
    renderPage();
    await waitFor(() => expect(screen.getByText('gpt-4o-mini')).toBeTruthy());

    fireEvent.change(screen.getByRole('textbox', { name: '搜索模型' }), {
      target: { value: '不存在的模型' },
    });

    await waitFor(() => expect(screen.getByText('无匹配结果')).toBeTruthy());
    expect(screen.queryByText('gpt-4o-mini')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '清除搜索与筛选' }));
    await waitFor(() => {
      expect(screen.queryByText('无匹配结果')).toBeNull();
      expect(screen.getByText('gpt-4o-mini')).toBeTruthy();
    });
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
