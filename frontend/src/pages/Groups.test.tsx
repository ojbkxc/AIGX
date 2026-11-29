/**
 * Groups 页面样板回归：守卫「表单弹窗走 FormDialog 原语」这条迁移。
 *
 * 覆盖样板的生命周期闭环：加载列表 → 新建（校验 / 成功 / 失败）→
 * 编辑回填 → 提交后关窗重载。接口按 request 层的真实路径打桩（fetch 直桩，
 * 信封形状与后端一致：{ success, data }）。语言钉死 zh（jsdom 的 navigator
 * 是 en-US，不钉文案会随环境漂移）。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from 'i18next';
import Groups from './Groups';
import '../i18n';

/** Groups 已迁 useQuery：每个用例独立 QueryClient（retry=false 让失败即时可见） */
function renderGroups(): ReturnType<typeof render> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <Groups />
    </QueryClientProvider>,
  );
}

const ERROR_BAR = '.ui-form-dialog-error';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

const GROUPS = [
  { name: 'default', ratio: 1, allowed_models: [], description: '' },
  { name: 'vip', ratio: 2, allowed_models: ['gpt-4'], description: 'VIP 分组' },
];

let fetchMock: ReturnType<typeof vi.fn>;

/** 按 URL + method 路由打桩；upsert='fail' 模拟后端 500（名称重复） */
function stubGroupsApi(upsert: 'ok' | 'fail' = 'ok'): void {
  fetchMock.mockImplementation(async (url: string, options: RequestInit = {}) => {
    const method = options.method ?? 'GET';
    if (url.endsWith('/api/groups') && method === 'GET') {
      return jsonResponse({ success: true, data: GROUPS });
    }
    if (url.endsWith('/api/ratios') && method === 'GET') {
      return jsonResponse({ success: true, data: { group_ratio: { vip: 2 } } });
    }
    if (url.endsWith('/api/groups') && method === 'POST') {
      if (upsert === 'fail') return jsonResponse({ error: '分组名已存在' }, 500);
      return jsonResponse({ success: true, data: { name: 'ok' } });
    }
    if (url.endsWith('/api/ratios') && method === 'PUT') {
      return jsonResponse({ success: true, data: {} });
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  });
}

/** 取最近一次写请求的请求体（POST /api/groups 的 payload） */
function lastUpsertBody(): Record<string, unknown> {
  const post = fetchMock.mock.calls.find(
    (c) => (c[1] as RequestInit | undefined)?.method === 'POST',
  );
  expect(post).toBeTruthy();
  return JSON.parse((post![1] as RequestInit).body as string);
}

beforeEach(async () => {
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

describe('Groups 样板 — FormDialog 生命周期', () => {
  it('加载分组列表与计费倍率，渲染表格', async () => {
    stubGroupsApi();
    renderGroups();
    await waitFor(() => expect(screen.getByText('vip')).toBeTruthy());
    expect(screen.getByText('default')).toBeTruthy();
    // 计费倍率徽章取自 RatioConfig（分组条目上的 ratio 不生效）
    expect(screen.getByText('×2')).toBeTruthy();
  });

  it('新建：空名称校验不提交，错误显示在弹窗内', async () => {
    stubGroupsApi();
    renderGroups();
    await waitFor(() => expect(screen.getByText('vip')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '+ 新建分组' }));
    expect(screen.getByRole('heading', { name: '新建分组' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(document.body.querySelector(ERROR_BAR)?.textContent).toContain('分组名称为必填项');
    // 校验不过不发任何写请求
    expect(fetchMock.mock.calls.some((c) => (c[1] as RequestInit)?.method === 'POST')).toBe(false);
  });

  it('新建：填写后提交成功，payload 对齐后端，关闭弹窗并重载', async () => {
    stubGroupsApi();
    renderGroups();
    await waitFor(() => expect(screen.getByText('vip')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '+ 新建分组' }));
    fireEvent.change(screen.getByPlaceholderText('例如：vip'), { target: { value: 'vip2' } });
    fireEvent.change(screen.getByPlaceholderText('(逗号分隔，留空则允许全部)'), {
      target: { value: 'a, b' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => (c[1] as RequestInit)?.method === 'POST')).toBe(true));
    expect(lastUpsertBody()).toMatchObject({
      name: 'vip2',
      ratio: 1,
      allowed_models: ['a', 'b'],
      description: '',
    });
    // 提交成功 → 弹窗关闭（FormDialog 生命周期由页面在成功后 onClose）
    await waitFor(() => expect(screen.queryByRole('heading', { name: '新建分组' })).toBeNull());
  });

  it('新建：提交失败时错误显示在弹窗内且弹窗不关', async () => {
    stubGroupsApi('fail');
    renderGroups();
    await waitFor(() => expect(screen.getByText('vip')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '+ 新建分组' }));
    fireEvent.change(screen.getByPlaceholderText('例如：vip'), { target: { value: 'dup' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => {
      expect(document.body.querySelector(ERROR_BAR)?.textContent).toContain('分组名已存在');
    });
    // 弹窗保持打开，用户可以改正后重试
    expect(screen.getByRole('heading', { name: '新建分组' })).toBeTruthy();
  });

  it('编辑：按 RatioConfig 回填初值，提交走同一条通道', async () => {
    stubGroupsApi();
    renderGroups();
    await waitFor(() => expect(screen.getByText('vip')).toBeTruthy());
    // 两行各一个「编辑」按钮，取 vip 行（default 在前）
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[1]);
    expect(screen.getByRole('heading', { name: '编辑分组' })).toBeTruthy();
    // 名称与计费倍率都回填（倍率取计费实际生效的 RatioConfig，不是条目上的旧值）
    expect((screen.getByPlaceholderText('例如：vip') as HTMLInputElement).value).toBe('vip');
    expect((screen.getByPlaceholderText('1.0') as HTMLInputElement).value).toBe('2');
    fireEvent.change(screen.getByPlaceholderText('例如：vip'), { target: { value: 'vip-pro' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => (c[1] as RequestInit)?.method === 'POST')).toBe(true));
    expect(lastUpsertBody().name).toBe('vip-pro');
    await waitFor(() => expect(screen.queryByRole('heading', { name: '编辑分组' })).toBeNull());
  });
});
