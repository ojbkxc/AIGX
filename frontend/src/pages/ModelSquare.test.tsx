/**
 * ModelSquare.test.tsx —— 「模型价格」（/pricing）new-api 对照新增能力测试：
 *
 * 1. 页面标题/菜单改名「模型价格」（路由与嵌入模式不变）；
 * 2. 表格 ↔ 卡片视图切换 + 标签页会话键 `mpg:view`（不破坏 `mpg:display` 形状）；
 * 3. 卡片内容：徽标、双计价、能力/上下文/厂商/标签/端点、真实性能徽标与「暂无数据」；
 * 4. 新增筛选维度：厂商 / 标签 / 端点 / 上下文长度（字段缺失时优雅降级）；
 * 5. 服务端 model_order：推荐排序 / 请求最多 / Token 最多（缺失时旧行为不变）；
 * 6. 详情抽屉：概览 / 能力与上下文 / 性能与可用性（真实数据，无数据明示「暂无数据」）；
 * 7. 管理员模型价格排序弹窗：GET/PUT 契约 + 旧后端显式标不可用；
 * 8. 上架/下架 = 模型价格显示/隐藏文案对齐。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from 'i18next';
import { ToastProvider } from '../components/Toast';
import ModelPricePage from './ModelPricePage';
import { i18nReady } from '../i18n';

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

const BASE_DATA = {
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
      vendor: 'openai',
      tags: ['tools', 'reasoning'],
      endpoints: ['/v1/chat/completions', '/v1/responses'],
      max_output_tokens: 16384,
      official_input_price: 25,
      official_output_price: 100,
      official_cache_price: 12.5,
      listed: true,
      priced: true,
      square_state: 'visible',
    },
    {
      model_name: 'claude-sonnet',
      input_price: 10,
      output_price: 30,
      cache_price: null,
      count_price: null,
      price_type: 'token',
      capabilities: ['chat', 'vision'],
      context_length: 200000,
      vendor: 'anthropic',
      tags: ['chat', 'vision'],
      endpoints: ['/v1/messages'],
      max_output_tokens: null,
      listed: true,
      priced: true,
    },
    {
      model_name: 'tiny-local',
      input_price: 0.1,
      output_price: 0.2,
      price_type: 'token',
      capabilities: [],
      context_length: 8000,
      vendor: 'local',
      tags: [],
      endpoints: [],
      listed: true,
      priced: true,
    },
    {
      model_name: 'free-demo',
      input_price: 0,
      output_price: 0,
      price_type: 'free',
      capabilities: ['chat'],
      vendor: 'openai',
      listed: true,
      priced: true,
    },
  ],
  currencies: { USD: 1, CNY: 2.5 },
  user_group_ratio: 1,
  user_group: 'default',
  user_billing_mode: 'token',
};

let fetchMock: ReturnType<typeof vi.fn>;
let filter: (url: string, method: string) => Response | null = () => null;

function stubApi(data: unknown = BASE_DATA): void {
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const target = String(url);
    const method = init?.method ?? 'GET';
    const custom = filter(target, method);
    if (custom) return custom;
    if (target.includes('/api/pricing/perf-metrics/summary')) {
      return jsonResponse({ success: true, data: { hours: 24, min_samples: 5, models: [] } });
    }
    if (target.includes('/api/pricing/perf-metrics')) {
      return jsonResponse({ success: true, data: {
        model_name: 'x', hours: 24, min_samples: 5, sample_size: 0, sufficient: false, summary: null, series: [],
      } });
    }
    if (target.includes('/api/pricing/model-square')) {
      return jsonResponse({ success: true, data: null }, 404);
    }
    if (target.includes('/api/pricing/public')) {
      return jsonResponse({ success: true, data });
    }
    if (target.includes('/api/pricing/conflicts')) {
      return jsonResponse({ success: true, data: { conflicts: [] } });
    }
    if (target.includes('/api/pricing')) {
      return jsonResponse({ success: true, data: [] });
    }
    throw new Error(`unexpected fetch: ${url} ${method}`);
  }) as unknown as ReturnType<typeof vi.fn>;
  vi.stubGlobal('fetch', fetchMock);
}

function setAdmin(): void {
  localStorage.setItem('role', 'admin');
}

function modelOrder(): string[] {
  return Array.from(document.querySelectorAll('.mpg-table tbody .mpg-model')).map((n) => n.textContent ?? '');
}

beforeEach(async () => {
  await i18nReady;
  localStorage.clear();
  sessionStorage.setItem('mpg:view', 'table');
  localStorage.setItem('mpg:display', JSON.stringify({ currency: 'CNY', unit: '1m' }));
  localStorage.setItem('i18n_lang', 'zh');
  await i18n.changeLanguage('zh');
  filter = () => null;
  stubApi();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('模型价格 — 标题与视图切换', () => {
  it('页面标题为「模型价格」，嵌入模式仍隐藏 H1', async () => {
    renderPage();
    await screen.findByText('gpt-4o-mini');
    expect(screen.getByRole('heading', { level: 1, name: '模型价格' })).toBeTruthy();
    cleanup();
    renderPage({ embedded: true });
    await screen.findByText('gpt-4o-mini');
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
  });

  it('首次进入默认展示价格卡片，点击模型名打开详情', async () => {
    sessionStorage.removeItem('mpg:view');
    renderPage();
    const name = await screen.findByRole('button', { name: 'gpt-4o-mini' });
    expect(name.closest('.mpg-card')).toBeTruthy();
    fireEvent.click(name);
    expect(await screen.findByRole('dialog', { name: 'gpt-4o-mini' })).toBeTruthy();
  });

  it('新标签页忽略旧列表偏好，Gemini 标识在卡片、抽屉和列表中一致', async () => {
    sessionStorage.removeItem('mpg:view');
    localStorage.setItem('mpg:view', 'table');
    const model = 'google/gemini-2.5-flash';
    stubApi({ ...BASE_DATA, models: [{ ...BASE_DATA.models[0], model_name: model, vendor: 'Google' }] });
    renderPage({ embedded: true });
    const button = await screen.findByRole('button', { name: model });
    const card = button.closest('article')!;
    expect(within(card).getByText('Google')).toBeTruthy();
    expect(card.querySelector('img')?.getAttribute('src')).toBe('/providers/gemini-color.svg');
    fireEvent.click(button);
    const drawer = await screen.findByRole('dialog', { name: model });
    expect(drawer.querySelector('img')?.getAttribute('src')).toBe('/providers/gemini-color.svg');
    fireEvent.click(within(drawer).getByRole('button', { name: '关闭' }));
    fireEvent.click(screen.getByRole('button', { name: '模型列表' }));
    const mark = document.querySelector('.mpg-model-mark')!;
    expect(mark.querySelector('img')?.getAttribute('src')).toBe('/providers/gemini-color.svg');
    fireEvent.error(mark.querySelector('img')!);
    expect(mark.querySelector('img')).toBeNull();
    expect(mark.textContent).toBe('G');
  });

  it('已选择表格；切到卡片网格并写标签页会话键 mpg:view（mpg:display 形状不变）', async () => {
    renderPage();
    await screen.findByText('gpt-4o-mini');
    expect(document.querySelector('.mpg-table')).toBeTruthy();
    expect(document.querySelector('.mpg-card-grid')).toBeNull();

    fireEvent.click(within(screen.getByRole('group', { name: '视图' })).getByRole('button', { name: '模型价格' }));
    await waitFor(() => expect(document.querySelector('.mpg-card-grid')).toBeTruthy());
    expect(document.querySelector('.mpg-table')).toBeNull();
    expect(sessionStorage.getItem('mpg:view')).toBe('card');
    expect(JSON.parse(localStorage.getItem('mpg:display') ?? '{}')).toEqual({ currency: 'CNY', unit: '1m' });

    // 重新进入：从 mpg:view 恢复卡片视图
    cleanup();
    renderPage();
    await waitFor(() => expect(document.querySelector('.mpg-card-grid')).toBeTruthy());
    // 切回表格
    fireEvent.click(within(screen.getByRole('group', { name: '视图' })).getByRole('button', { name: '模型列表' }));
    await waitFor(() => expect(document.querySelector('.mpg-table')).toBeTruthy());
    expect(sessionStorage.getItem('mpg:view')).toBe('table');
  });

  it('卡片视图：徽标 / 双计价 / 能力上下文 / 厂商标签端点 / 性能徽标', async () => {
    filter = (url) => {
      if (url.includes('/api/pricing/perf-metrics/summary')) {
        return jsonResponse({ success: true, data: {
          hours: 24, min_samples: 5, models: [
            { model_name: 'gpt-4o-mini', request_count: 120, avg_latency_ms: 820, success_rate: 99.5, avg_tps: 55.2, avg_ttft_ms: 300 },
          ],
        } });
      }
      return null;
    };
    sessionStorage.setItem('mpg:view', 'card');
    renderPage();
    await waitFor(() => expect(document.querySelector('.mpg-card-grid')).toBeTruthy());
    const card = document.querySelector('[data-model="gpt-4o-mini"]') as HTMLElement;
    expect(card).toBeTruthy();
    expect(within(card).getByText('官方价 1 折')).toBeTruthy();
    expect(within(card).getByText('¥2.5')).toBeTruthy();
    expect(within(card).getByText('工具调用')).toBeTruthy();
    expect(within(card).getByText('上下文 128,000')).toBeTruthy();
    expect(within(card).getByText('最大输出 16,384')).toBeTruthy();
    expect(within(card).getByText('openai')).toBeTruthy();
    expect(within(card).getByText('reasoning')).toBeTruthy();
    expect(within(card).queryByText('/v1/chat/completions')).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: '显示模型详情' }));
    expect(within(card).getByText('/v1/chat/completions')).toBeTruthy();
    // 真实性能统计
    await waitFor(() => expect(within(card).getByText('成功率 99.5%')).toBeTruthy());
    expect(within(card).getByText('延迟 820 ms')).toBeTruthy();
    // 无统计模型 → 明示暂无数据
    const tiny = document.querySelector('[data-model="tiny-local"]') as HTMLElement;
    expect(within(tiny).queryByText('性能统计：暂无数据')).toBeNull();
    fireEvent.click(within(tiny).getByRole('button', { name: '显示模型详情' }));
    expect(within(tiny).getByText('性能统计：暂无数据')).toBeTruthy();
    // 卡片内免费徽标
    const free = document.querySelector('[data-model="free-demo"]') as HTMLElement;
    expect(free.querySelector('.mpg-free-badge')?.textContent).toBe('免费');
  });

  it.each(['token', 'count'])('卡片把当前套餐放在参考价之前，保留按次回退规则（%s）', async mode => {
    sessionStorage.setItem('mpg:view', 'card');
    stubApi({ ...BASE_DATA, user_billing_mode: mode });
    renderPage();
    const card = (await screen.findByText('gpt-4o-mini')).closest('article')!;
    const blocks = card.querySelectorAll('.mpg-card-price-block');
    expect(blocks).toHaveLength(2);
    expect(blocks[0].textContent).toContain(mode === 'count' ? '¥0.4' : '¥2.5');
    expect(blocks[1].textContent).toContain(mode === 'count' ? '按量套餐参考' : '按次套餐参考');
    expect(blocks[1].textContent).toContain(mode === 'count' ? '¥2.5' : '¥0.4');
    const local = screen.getByText('tiny-local').closest('article')!;
    expect(local.textContent?.includes('按固定额度')).toBe(mode === 'count');
    expect(screen.getByText('free-demo').closest('article')!.querySelector('.mpg-card-price-block')).toBeNull();
    expect(card.querySelector('img')?.getAttribute('src')).toBe('/model-icons/openai.svg');
    expect(local.querySelector('img')).toBeNull();
  });

  it('卡片视图 + 管理员：行内编辑表单与上下架按钮保留', async () => {
    setAdmin();
    sessionStorage.setItem('mpg:view', 'card');
    renderPage();
    await waitFor(() => expect(document.querySelector('.mpg-card-grid')).toBeTruthy());
    const card = document.querySelector('[data-model="gpt-4o-mini"]') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: '编辑价格' }));
    await waitFor(() => expect(within(card).getByLabelText('计价方式')).toBeTruthy());
    expect(within(card).getByRole('button', { name: '保存' })).toBeTruthy();
    expect(within(card).getByRole('button', { name: '下架' })).toBeTruthy();
  });
});

describe('模型价格 — 新增筛选维度（厂商 / 标签 / 端点 / 上下文）', () => {
  async function openFilters(): Promise<void> {
    const toggle = screen.getByRole('button', { name: '筛选' });
    if (toggle.getAttribute('aria-expanded') === 'false') fireEvent.click(toggle);
  }

  it('厂商筛选 + 重置高级筛选后恢复', async () => {
    renderPage();
    await screen.findByText('gpt-4o-mini');
    await openFilters();
    fireEvent.change(screen.getByRole('combobox', { name: '厂商筛选' }), { target: { value: 'anthropic' } });
    await waitFor(() => expect(modelOrder()).toEqual(['claude-sonnet']));
    // 选中模型后重置高级筛选（保留搜索）
    fireEvent.click(screen.getByRole('button', { name: '重置高级筛选' }));
    await waitFor(() => expect(modelOrder().length).toBe(4));
  });

  it('标签筛选、端点筛选、上下文筛选分别生效', async () => {
    renderPage();
    await screen.findByText('gpt-4o-mini');
    await openFilters();
    fireEvent.change(screen.getByRole('combobox', { name: '标签筛选' }), { target: { value: 'reasoning' } });
    await waitFor(() => expect(modelOrder()).toEqual(['gpt-4o-mini']));
    fireEvent.change(screen.getByRole('combobox', { name: '标签筛选' }), { target: { value: '' } });

    fireEvent.change(screen.getByRole('combobox', { name: '端点筛选' }), { target: { value: '/v1/messages' } });
    await waitFor(() => expect(modelOrder()).toEqual(['claude-sonnet']));
    fireEvent.change(screen.getByRole('combobox', { name: '端点筛选' }), { target: { value: '' } });

    fireEvent.change(screen.getByRole('combobox', { name: '上下文长度筛选' }), { target: { value: 'small' } });
    await waitFor(() => expect(modelOrder()).toEqual(['tiny-local']));
    fireEvent.change(screen.getByRole('combobox', { name: '上下文长度筛选' }), { target: { value: '128k' } });
    await waitFor(() => expect(modelOrder().sort()).toEqual(['claude-sonnet', 'gpt-4o-mini']));
  });

  it('搜索扩展到厂商 / 能力 / 标签 / 端点字段', async () => {
    renderPage();
    await screen.findByText('gpt-4o-mini');
    const search = screen.getByRole('textbox', { name: '搜索模型' });
    fireEvent.change(search, { target: { value: 'anthropic' } });
    await waitFor(() => expect(modelOrder()).toEqual(['claude-sonnet']));
    fireEvent.change(search, { target: { value: 'reasoning' } });
    await waitFor(() => expect(modelOrder()).toEqual(['gpt-4o-mini']));
  });

  it('页无新字段时（旧后端）整组筛选项不渲染（优雅降级）', async () => {
    stubApi({
      models: [
        { model_name: 'legacy-a', input_price: 1, output_price: 2, price_type: 'token' },
      ],
      currencies: { USD: 1, CNY: 2.5 },
      user_billing_mode: 'token',
    });
    renderPage();
    await screen.findByText('legacy-a');
    await openFilters();
    expect(screen.queryByRole('combobox', { name: '厂商筛选' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: '标签筛选' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: '端点筛选' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: '上下文长度筛选' })).toBeNull();
  });
});

describe('模型价格 — 服务端 model_order 排序', () => {
  const ORDERED = {
    ...BASE_DATA,
    models: [
      { model_name: 'alpha', input_price: 3, output_price: 6, price_type: 'token', listed: true, priced: true },
      { model_name: 'beta', input_price: 1, output_price: 2, price_type: 'token', listed: true, priced: true },
      { model_name: 'gamma', input_price: 0, output_price: 0, price_type: 'free', listed: true, priced: true },
    ],
    model_order: { recommended: ['beta', 'alpha'], requests: ['alpha', 'beta'], tokens: ['beta', 'alpha'] },
  };

  it('默认「推荐排序」，可切请求最多 / Token 最多 / 模型名；免费仍置顶', async () => {
    stubApi(ORDERED);
    renderPage();
    await screen.findByText('alpha');
    const sort = screen.getByRole('combobox', { name: '排序' }) as HTMLSelectElement;
    expect(sort.value).toBe('recommended');
    expect(modelOrder()).toEqual(['gamma', 'beta', 'alpha']);
    fireEvent.change(sort, { target: { value: 'requests' } });
    expect(modelOrder()).toEqual(['gamma', 'alpha', 'beta']);
    fireEvent.change(sort, { target: { value: 'tokens' } });
    expect(modelOrder()).toEqual(['gamma', 'beta', 'alpha']);
    fireEvent.change(sort, { target: { value: 'model' } });
    expect(modelOrder()).toEqual(['gamma', 'alpha', 'beta']);
  });

  it('无 model_order 时排序选项不含推荐/用量档位，默认仍输入价升序', async () => {
    stubApi({
      ...ORDERED,
      models: ORDERED.models.filter((m) => m.price_type === 'token'),
      model_order: undefined,
    });
    renderPage();
    await screen.findByText('alpha');
    const sort = screen.getByRole('combobox', { name: '排序' }) as HTMLSelectElement;
    expect(sort.value).toBe('input-asc');
    expect(Array.from(sort.options).some((o) => o.value === 'recommended')).toBe(false);
    expect(modelOrder()).toEqual(['beta', 'alpha']);
  });
});

describe('模型价格 — 详情抽屉', () => {
  async function openDrawer(model = 'gpt-4o-mini'): Promise<HTMLElement> {
    fireEvent.click(await screen.findByRole('button', { name: `查看 ${model} 详情` }));
    return (await screen.findByRole('dialog', { name: model })) as HTMLElement;
  }

  it('概览：价格明细 / 倍率与官方价；能力与上下文；性能样本不足明示暂无数据', async () => {
    filter = (url) => {
      if (url.includes('/api/pricing/perf-metrics')) {
        return jsonResponse({ success: true, data: {
          model_name: 'gpt-4o-mini', hours: 24, min_samples: 5, sample_size: 2, sufficient: false,
          summary: null, series: [],
        } });
      }
      return null;
    };
    renderPage();
    await screen.findByText('gpt-4o-mini');
    const dialog = await openDrawer();
    expect(within(dialog).getByText('价格明细')).toBeTruthy();
    expect(within(dialog).getByText('¥2.5 / 百万 Token')).toBeTruthy();
    expect(within(dialog).getByText('本站实付约为官方价 1 折', { exact: false })).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('tab', { name: '能力与上下文' }));
    expect(within(dialog).getByText('128,000')).toBeTruthy();
    expect(within(dialog).getByText('16,384')).toBeTruthy();
    expect(within(dialog).getByText('openai')).toBeTruthy();
    expect(within(dialog).getByText('/v1/chat/completions')).toBeTruthy();
    // 无 vendor 的行显示暂无数据
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    const dialog2 = await openDrawer('tiny-local');
    fireEvent.click(within(dialog2).getByRole('tab', { name: '能力与上下文' }));
    expect(within(dialog2).getAllByText('暂无数据').length).toBeGreaterThanOrEqual(2);
    expect(within(dialog2).getByText('local')).toBeTruthy();

    fireEvent.click(within(dialog2).getByRole('tab', { name: '性能与可用性' }));
    await waitFor(() => expect(within(dialog2).getByText('暂无数据')).toBeTruthy());
    expect(within(dialog2).getByText(/请求样本不足/)).toBeTruthy();
  });

  it('性能统计有真实数据时展示指标与时间序列；详情接口 404 时明示暂无数据', async () => {
    filter = (url) => {
      if (url.includes('/api/pricing/perf-metrics?model=gpt-4o-mini')) {
        return jsonResponse({ success: true, data: {
          model_name: 'gpt-4o-mini', hours: 24, window_start: 1, window_end: 2,
          min_samples: 5, sample_size: 42, sufficient: true, sampled: false,
          summary: { avg_latency_ms: 640.4, avg_ttft_ms: 210, success_rate: 98.7, avg_tps: 44.1, request_count: 42 },
          series: [{ ts: 1797000000, avg_latency_ms: 600, avg_ttft_ms: 200, success_rate: 99, avg_tps: 40, request_count: 12 }],
        } });
      }
      if (url.includes('/api/pricing/perf-metrics?model=tiny-local')) {
        return jsonResponse({ error: 'not found' }, 404);
      }
      return null;
    };
    renderPage();
    await screen.findByText('gpt-4o-mini');
    const dialog = await openDrawer();
    fireEvent.click(within(dialog).getByRole('tab', { name: '性能与可用性' }));
    await waitFor(() => expect(within(dialog).getByText('98.7%')).toBeTruthy());
    expect(within(dialog).getByText('640 ms')).toBeTruthy();
    expect(within(dialog).getByText('210 ms')).toBeTruthy();
    expect(within(dialog).getByText('44.1 tok/s')).toBeTruthy();
    expect(within(dialog).getByText('42')).toBeTruthy();
    expect(within(dialog).getByText('在模型价格展示')).toBeTruthy();
    expect(within(dialog).getAllByText('12').length).toBeGreaterThanOrEqual(1);

    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    const dialog2 = await openDrawer('tiny-local');
    fireEvent.click(within(dialog2).getByRole('tab', { name: '性能与可用性' }));
    await waitFor(() => expect(within(dialog2).getByText(/性能统计暂不可用/)).toBeTruthy());
    expect(within(dialog2).getByText('暂无数据')).toBeTruthy();
  });

  it('管理端详情显示模型价格可见性（已下架 = 已从模型价格隐藏）', async () => {
    setAdmin();
    stubApi({
      ...BASE_DATA,
      models: [
        ...BASE_DATA.models,
        {
          model_name: 'hidden-model', input_price: 1, output_price: 2, price_type: 'token',
          listed: false, priced: true, square_state: 'hidden',
        },
      ],
    });
    renderPage();
    await screen.findByText('gpt-4o-mini');
    fireEvent.click(screen.getByRole('switch', { name: '显示未定价 / 已下架' }));
    await screen.findByText('hidden-model');
    fireEvent.click(screen.getByRole('button', { name: '查看 hidden-model 详情' }));
    const dialog = (await screen.findByRole('dialog', { name: 'hidden-model' })) as HTMLElement;
    fireEvent.click(within(dialog).getByRole('tab', { name: '性能与可用性' }));
    expect(within(dialog).getByText('已从模型价格隐藏')).toBeTruthy();
  });
});

describe('模型价格 — 管理员排序设置', () => {
  const SETTING = {
    setting: { sort_mode: 'manual', sort_metric: 'requests', sort_days: 7, sort_models: ['claude-sonnet'] },
    order: { recommended: ['claude-sonnet'], requests: ['claude-sonnet'], tokens: [] },
    usage: [{ model_name: 'claude-sonnet', requests: 1200, tokens: 500000 }],
    days: 7,
    sampled: false,
  };
  let putBody: Record<string, unknown> | undefined;

  it('GET 设置 → 调整顺序 / 添加模型 → PUT 保存', async () => {
    setAdmin();
    filter = (url, method) => {
      if (url.includes('/api/pricing/model-square') && method === 'GET') {
        return jsonResponse({ success: true, data: SETTING });
      }
      if (url.includes('/api/pricing/model-square') && method === 'PUT') {
        return jsonResponse({ success: true, data: SETTING });
      }
      return null;
    };
    renderPage();
    await screen.findByText('gpt-4o-mini');
    fireEvent.click(screen.getByRole('button', { name: '模型价格排序' }));
    const dialog = (await screen.findByRole('dialog', { name: '模型价格排序' })) as HTMLElement;
    await waitFor(() => expect(within(dialog).getByRole('combobox', { name: '排序方式' })).toBeTruthy());
    expect((within(dialog).getByRole('combobox', { name: '排序方式' }) as HTMLSelectElement).value).toBe('manual');

    // 添加模型 gpt-4o-mini 并上移
    fireEvent.change(within(dialog).getByRole('combobox', { name: '选择要添加的模型' }), { target: { value: 'gpt-4o-mini' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '添加' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '上移 gpt-4o-mini' }));

    // 切到按使用量：显示统计指标/周期与真实用量排行
    fireEvent.change(within(dialog).getByRole('combobox', { name: '排序方式' }), { target: { value: 'usage' } });
    expect(within(dialog).getByText('用量排行（最近 7 天）')).toBeTruthy();
    expect(within(dialog).getByText('1,200')).toBeTruthy();

    // 抓取 PUT body
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (String(url).includes('/api/pricing/model-square') && method === 'PUT') {
        putBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return jsonResponse({ success: true, data: SETTING });
      }
      if (String(url).includes('/api/pricing/model-square')) return jsonResponse({ success: true, data: SETTING });
      if (String(url).includes('/api/pricing/public')) return jsonResponse({ success: true, data: BASE_DATA });
      return jsonResponse({ success: true, data: [] });
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存排序' }));
    await waitFor(() => expect(putBody).toBeTruthy());
    expect(putBody).toMatchObject({
      sort_mode: 'usage',
      sort_metric: 'requests',
      sort_days: 7,
      sort_models: ['gpt-4o-mini', 'claude-sonnet'],
    });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '模型价格排序' })).toBeNull());
  });

  it('旧后端（404）时弹窗显式标不可用，无保存按钮', async () => {
    setAdmin();
    renderPage();
    await screen.findByText('gpt-4o-mini');
    fireEvent.click(screen.getByRole('button', { name: '模型价格排序' }));
    const dialog = (await screen.findByRole('dialog', { name: '模型价格排序' })) as HTMLElement;
    await waitFor(() => expect(within(dialog).getByText('暂不可用')).toBeTruthy());
    expect(within(dialog).getByText(/当前后端不支持模型价格排序设置/)).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: '保存排序' })).toBeNull();
  });
});

describe('模型价格 — 上下架 = 广场显示/隐藏文案', () => {
  it('管理员管理视图提示「上架即展示 / 下架即隐藏」', async () => {
    setAdmin();
    renderPage();
    await screen.findByText('gpt-4o-mini');
    fireEvent.click(screen.getByRole('switch', { name: '显示未定价 / 已下架' }));
    await waitFor(() => expect(
      screen.getByText('「上架」即在模型价格展示；「下架」即从模型价格隐藏，客户调用会被拒绝（403）。'),
    ).toBeTruthy());
  });
});

describe('模型价格 — 第三批 A 移动端密度与价格对比', () => {
  it('视图按钮命名为「模型价格 / 模型列表」；旧持久化值 cards 兼容读作卡片', async () => {
    sessionStorage.setItem('mpg:view', 'cards');
    renderPage();
    await waitFor(() => expect(document.querySelector('.mpg-card-grid')).toBeTruthy());
    const viewGroup = screen.getByRole('group', { name: '视图' });
    expect(within(viewGroup).getByRole('button', { name: '模型价格' })).toBeTruthy();
    expect(within(viewGroup).getByRole('button', { name: '模型列表' })).toBeTruthy();
    fireEvent.click(within(viewGroup).getByRole('button', { name: '模型列表' }));
    await waitFor(() => expect(document.querySelector('.mpg-table')).toBeTruthy());
    expect(sessionStorage.getItem('mpg:view')).toBe('table');
    // 视图切换 / 能力筛选共享同一份公开定价快照：不重新请求 /api/pricing/public（e2e reads=1 契约）
    const publicReads = fetchMock.mock.calls.filter(([u]) => String(u).includes('/api/pricing/public')).length;
    expect(publicReads).toBe(1);
  });

  it('卡片能力标签：点击筛选 + aria-pressed，再点取消', async () => {
    sessionStorage.setItem('mpg:view', 'card');
    renderPage();
    await waitFor(() => expect(document.querySelector('.mpg-card-grid')).toBeTruthy());
    expect(document.querySelectorAll('.mpg-market-card')).toHaveLength(4);
    // 能力标签位于 .mpg-market-tags 内的按钮（供 e2e 契约）
    const card = document.querySelector('[data-model="gpt-4o-mini"]') as HTMLElement;
    const tag = card.querySelector('.mpg-market-tags button[aria-pressed]') as HTMLButtonElement;
    expect(tag).toBeTruthy();
    fireEvent.click(tag);
    await waitFor(() => expect(document.querySelectorAll('.mpg-market-card')).toHaveLength(1));
    const pressed = document.querySelector('.mpg-market-tags button[aria-pressed]') as HTMLButtonElement;
    expect(pressed.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(pressed);
    await waitFor(() => expect(document.querySelectorAll('.mpg-market-card')).toHaveLength(4));
  });

  it('卡片「显示模型详情」内联展开调用示例，且「详情」抽屉仍可打开', async () => {
    sessionStorage.setItem('mpg:view', 'card');
    renderPage();
    await waitFor(() => expect(document.querySelector('.mpg-card-grid')).toBeTruthy());
    const card = document.querySelector('[data-model="gpt-4o-mini"]') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: '显示模型详情' }));
    // tools 能力模型不是 chat 试用模型 → 提供「查看适用的 API 接口」
    await waitFor(() => expect(within(card).getByRole('link', { name: '查看适用的 API 接口' })).toBeTruthy());
    expect(within(card).getByRole('link', { name: '查看适用的 API 接口' }).getAttribute('href')).toBe('/keys?tab=api');
    fireEvent.click(within(card).getByRole('button', { name: '收起模型详情' }));
    await waitFor(() => expect(within(card).queryByRole('link', { name: '查看适用的 API 接口' })).toBeNull());
    // chat 能力模型内联展开后可直达调用示例（与 e2e 契约一致）
    const chatCard = document.querySelector('[data-model="free-demo"]') as HTMLElement;
    fireEvent.click(within(chatCard).getByRole('button', { name: '显示模型详情' }));
    await waitFor(() => expect(within(chatCard).getByRole('link', { name: '查看调用示例' })).toBeTruthy());
    expect(within(chatCard).getByRole('link', { name: '查看调用示例' }).getAttribute('href')).toBe('/keys?model=free-demo');
    fireEvent.click(within(chatCard).getByRole('button', { name: '收起模型详情' }));
    // 「详情」抽屉按钮仍独立可用
    fireEvent.click(within(card).getByRole('button', { name: '详情' }));
    expect(await screen.findByRole('dialog', { name: 'gpt-4o-mini' })).toBeTruthy();
  });

  it('卡片对比勾选：data-picked 标记 + 「加入对比」引导文案', async () => {
    sessionStorage.setItem('mpg:view', 'card');
    renderPage();
    await waitFor(() => expect(document.querySelector('.mpg-card-grid')).toBeTruthy());
    const card = document.querySelector('[data-model="gpt-4o-mini"]') as HTMLElement;
    expect(card.getAttribute('data-picked')).toBeNull();
    expect(within(card).getByText('加入对比')).toBeTruthy();
    fireEvent.click(within(card).getByRole('checkbox', { name: '对比 gpt-4o-mini' }));
    await waitFor(() => expect(card.getAttribute('data-picked')).toBe('true'));
    fireEvent.click(within(card).getByRole('checkbox', { name: '对比 gpt-4o-mini' }));
    await waitFor(() => expect(card.getAttribute('data-picked')).toBeNull());
  });

  it('表格行内的移动端能力标签可筛选（aria-pressed），并带「加入对比」引导', async () => {
    renderPage();
    await screen.findByText('gpt-4o-mini');
    const row = screen.getByText('gpt-4o-mini').closest('tr') as HTMLElement;
    expect(within(row).getByText('加入对比')).toBeTruthy();
    const caps = row.querySelector('.mpg-mobile-caps') as HTMLElement;
    expect(caps).toBeTruthy();
    fireEvent.click(within(caps).getByRole('button', { name: '工具调用' }));
    await waitFor(() => expect(modelOrder()).toEqual(['gpt-4o-mini']));
    const filteredCaps = screen.getByText('gpt-4o-mini').closest('tr')!.querySelector('.mpg-mobile-caps') as HTMLElement;
    expect(within(filteredCaps).getByRole('button', { name: '工具调用' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(filteredCaps).getByRole('button', { name: '工具调用' }));
    await waitFor(() => expect(modelOrder().length).toBe(4));
  });

  it('最小上下文长度筛选生效并可随重置高级筛选清除', async () => {
    renderPage();
    await screen.findByText('gpt-4o-mini');
    const toggle = screen.getByRole('button', { name: '筛选' });
    if (toggle.getAttribute('aria-expanded') === 'false') fireEvent.click(toggle);
    fireEvent.change(screen.getByRole('combobox', { name: '最小上下文长度' }), { target: { value: '131072' } });
    await waitFor(() => expect(modelOrder()).toEqual(['claude-sonnet']));
    fireEvent.click(screen.getByRole('button', { name: '重置高级筛选' }));
    await waitFor(() => expect(modelOrder().length).toBe(4));
  });
});
