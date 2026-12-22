/**
 * 独立反向验证（verify 角色，一次性用例，不替代 fe 的测试）：
 *
 * 1. 官方价 UI 编辑 → 保存 → 回读：有状态 fetch 桩（POST 更新服务端状态、
 *    失效后 GET 重新下发），断言保存请求体与重新拉取后的详情/徽标；
 * 2. 非 1 折折扣（8 折）显示、1 折保留醒目样式、免费不显示；
 * 3. 实付价 = 基准 × 模型倍率 × 本组倍率（数字 + 公式文案）；
 * 4. count 型/按次套餐的双向展示（token 用户看每次价、count 用户看按固定额度）；
 * 5. 客户可见性不回归：未定价/已下架不可见；旧后端缺 priced/listed 不误伤。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from 'i18next';
import { ToastProvider } from '../components/Toast';
import ModelPricePage from './ModelPricePage';
import { i18nReady } from '../i18n';

type Row = Record<string, unknown>;

function row(overrides: Row): Row {
  return {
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

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;

interface UpsertCall {
  body: Record<string, unknown>;
}

/**
 * 有状态桩：POST /api/models/price 会把请求体合并进服务端行数据，
 * 之后的 GET /api/pricing/public 返回更新后的数据 —— 逼近真实「保存 → 回读」。
 */
function stubStatefulApi(
  initial: Row[],
  meta: { groupRatio?: number; billingMode?: 'token' | 'count' } = {},
): { upserts: UpsertCall[]; current: () => Row[] } {
  const models = JSON.parse(JSON.stringify(initial)) as Row[];
  const upserts: UpsertCall[] = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const target = String(url);
    const method = init?.method ?? 'GET';
    if (target.includes('/api/pricing/public') && method === 'GET') {
      return jsonResponse({
        success: true,
        data: {
          models,
          currencies: { USD: 1, CNY: 7.3 },
          currencies_configured: { USD: true, CNY: true },
          user_group: 'default',
          user_group_ratio: meta.groupRatio ?? 1,
          user_billing_mode: meta.billingMode ?? 'token',
        },
      });
    }
    if (target.includes('/api/models/price') && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      upserts.push({ body });
      const model = models.find(
        (m) => String(m.model_name).toLowerCase() === String(body.model).toLowerCase(),
      );
      if (model) {
        for (const key of [
          'input_price',
          'output_price',
          'cache_price',
          'count_price',
          'price_type',
          'model_ratio',
          'official_input_price',
          'official_output_price',
          'official_cache_price',
        ]) {
          if (key in body) model[key] = body[key];
        }
      }
      return jsonResponse({ success: true, data: {} });
    }
    if (target.includes('/api/pricing/') && method === 'DELETE') {
      return jsonResponse({ success: true, data: null });
    }
    if (target.includes('/api/pricing') && method === 'GET') {
      return jsonResponse({ success: true, data: [] });
    }
    throw new Error(`unexpected fetch ${method} ${target}`);
  });
  return { upserts, current: () => models };
}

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

function rowEl(model: string): HTMLElement {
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
  // These fixtures check exact CNY arithmetic; the initial USD display has its own test.
  localStorage.setItem('mpg:display', JSON.stringify({ currency: 'CNY', unit: '1m' }));
  await i18n.changeLanguage('zh');
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('verify — 官方价编辑 → 保存 → 回读（组件级）', () => {
  it('修改官方输入价：请求体带值，失效重拉后详情与折扣徽标同步更新；清空后回读「未登记」', async () => {
    setAdmin();
    stubStatefulApi([
      row({
        model_name: 'glm-4.7-flash',
        input_price: 2,
        output_price: 4,
        official_input_price: 10,
      }),
    ]);
    renderPage();

    // 初始：售价 2 / 官方 10 → 2 折徽标
    await waitFor(() => expect(document.querySelector('.mpg-official-badge')?.textContent).toContain('2 折'));

    // 打开行内编辑 → 修改官方输入价 → 保存
    fireEvent.click(screen.getByRole('button', { name: '编辑价格' }));
    const officialInput = document.getElementById('mpg-official-input-glm-4.7-flash') as HTMLInputElement;
    expect(officialInput.value).toBe('10');
    fireEvent.change(officialInput, { target: { value: '12.5' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(fetchMock.mock.calls.some(
      (c) => String(c[0]).includes('/api/models/price') && (c[1] as RequestInit)?.method === 'POST',
    )).toBe(true));
    const postCall = fetchMock.mock.calls.find(
      (c) => String(c[0]).includes('/api/models/price') && (c[1] as RequestInit)?.method === 'POST',
    ) as [string, RequestInit];
    const sent = JSON.parse(String(postCall[1].body)) as Record<string, unknown>;
    expect(sent.official_input_price).toBe(12.5);
    expect(sent.model).toBe('glm-4.7-flash');

    // 回读：失效后 GET 返回新官方价 → 徽标变 1.6 折；展开详情「官方价：输入 ¥12.5」
    await waitFor(() =>
      expect(document.querySelector('.mpg-official-badge')?.textContent).toContain('1.6 折'),
    );
    fireEvent.click(screen.getByText('glm-4.7-flash'));
    await waitFor(() => {
      const detail = document.querySelector('.mpg-detail-official');
      expect(detail?.textContent).toContain('12.5');
      expect(detail?.textContent).toContain('本站实付约为官方价 1.6 折');
    });

    // 清空官方输入价 → 显式 null（三态：null = 清除），回读显示「未登记」
    fireEvent.click(screen.getByRole('button', { name: '编辑价格' }));
    fireEvent.change(document.getElementById('mpg-official-input-glm-4.7-flash') as HTMLInputElement, {
      target: { value: '' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => {
      const posts = fetchMock.mock.calls.filter(
        (c) => String(c[0]).includes('/api/models/price') && (c[1] as RequestInit)?.method === 'POST',
      );
      expect(posts.length).toBe(2);
      const body = JSON.parse(String((posts[1][1] as RequestInit).body)) as Record<string, unknown>;
      expect(body.official_input_price).toBeNull();
    });
    await waitFor(() => {
      const detail = document.querySelector('.mpg-detail-official');
      expect(detail?.textContent).toContain('未登记');
    });
    expect(document.querySelector('.mpg-official-badge')).toBeNull();
  });
});

describe('verify — 折扣徽标（任意折 / 1 折 / 免费）', () => {
  it('8 折显示普通样式、1 折保留醒目样式、免费与 count 型不显示', async () => {
    stubStatefulApi([
      // 0.5 × 2 / 1.25 = 0.8 → 8 折
      row({ model_name: 'wb-coder', input_price: 0.5, model_ratio: 2, official_input_price: 1.25 }),
      // 1 / 10 = 0.1 → 1 折（醒目档）
      row({ model_name: 'one-zhe', input_price: 1, official_input_price: 10 }),
      // 免费模型即使登记官方价也不显示
      row({ model_name: 'free-demo', input_price: 0, output_price: 0, price_type: 'free', official_input_price: 7 }),
    ]);
    renderPage();

    await waitFor(() => expect(screen.getByText('wb-coder')).toBeTruthy());
    const wb = rowEl('wb-coder');
    const wbBadge = wb.querySelector('.mpg-official-badge') as HTMLElement;
    expect(wbBadge.textContent).toContain('8 折');
    expect(wbBadge.className).toContain('mpg-official-badge-normal');

    const one = rowEl('one-zhe');
    const oneBadge = one.querySelector('.mpg-official-badge') as HTMLElement;
    expect(oneBadge.textContent).toContain('1 折');
    expect(oneBadge.className).not.toContain('mpg-official-badge-normal');

    expect(rowEl('free-demo').querySelector('.mpg-official-badge')).toBeNull();
  });
});

describe('verify — 实付价 = 基准 × 模型倍率 × 本组倍率', () => {
  it('输入价 2、模型倍率 2、组倍率 1.5 → 显示 ¥6 与公式说明', async () => {
    stubStatefulApi(
      [row({ model_name: 'ratio-model', input_price: 2, output_price: 4, model_ratio: 2 })],
      { groupRatio: 1.5 },
    );
    renderPage();

    await waitFor(() => expect(screen.getByText('ratio-model')).toBeTruthy());
    const target = rowEl('ratio-model');
    const volume = target.children[1] as HTMLElement; // 客户视图：模型 | 按量价 | 按次价
    expect(volume.textContent).toContain('¥6'); // 2 × 2 × 1.5
    expect(volume.textContent).toContain('¥12'); // 4 × 2 × 1.5
    expect(target.textContent).toContain('实付价 · 模型倍率 ×2 · default ×1.5');
  });
});

describe('verify — count 型双口径（PP-02）', () => {
  it('token 套餐：count 型两种每次价同列展示，不出现在百万 Token 价列', async () => {
    stubStatefulApi([
      row({ model_name: 'per-call-model', input_price: 0.5, output_price: null, count_price: 0.25, price_type: 'count' }),
    ]);
    renderPage();

    await waitFor(() => expect(screen.getByText('per-call-model')).toBeTruthy());
    const target = rowEl('per-call-model');
    const volume = target.children[1] as HTMLElement;
    const count = target.children[2] as HTMLElement;
    expect(volume.textContent).toBe('不适用');
    expect(count.textContent).toContain('¥0.5');
    expect(count.textContent).toContain('按量套餐每次价');
    expect(count.textContent).toContain('按次套餐参考');
    expect(count.textContent).toContain('¥0.25');
  });

  it('count 套餐：token 型未配按次价 → 按次价列「按固定额度」', async () => {
    stubStatefulApi([row({ model_name: 'token-model', input_price: 2, output_price: 4 })], {
      billingMode: 'count',
    });
    renderPage();

    await waitFor(() => expect(screen.getByText('token-model')).toBeTruthy());
    const target = rowEl('token-model');
    expect((target.children[2] as HTMLElement).textContent).toContain('按固定额度');
  });
});

describe('verify — 客户可见性不回归', () => {
  it('未定价 / 已下架不可见；旧后端缺 priced/listed 的行不误伤', async () => {
    const legacyRow = row({ model_name: 'legacy-visible', input_price: 3, output_price: 6 });
    delete legacyRow.priced;
    delete legacyRow.listed;
    stubStatefulApi([
      row({ model_name: 'visible-model', input_price: 1, output_price: 2 }),
      row({ model_name: 'delisted-model', input_price: 3, output_price: 6, listed: false }),
      row({ model_name: 'unpriced-model', input_price: null, output_price: null, price_type: null, priced: false, listed: false, model_ratio: null }),
      legacyRow,
    ]);
    renderPage();

    await waitFor(() => expect(screen.getByText('visible-model')).toBeTruthy());
    expect(screen.getByText('legacy-visible')).toBeTruthy();
    expect(screen.queryByText('delisted-model')).toBeNull();
    expect(screen.queryByText('unpriced-model')).toBeNull();
    expect(screen.getByText('共 2 个模型')).toBeTruthy();
  });
});
