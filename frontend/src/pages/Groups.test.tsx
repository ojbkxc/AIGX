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
import { i18nReady } from '../i18n';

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
  { name: 'ViP+Team', ratio: 2, allowed_models: ['gpt-4'], purge_enabled: false, description: 'VIP 分组' },
];

let fetchMock: ReturnType<typeof vi.fn>;

/** 按 URL + method 路由打桩；upsert='fail' 模拟后端 500（名称重复） */
function stubGroupsApi(upsert: 'ok' | 'fail' | 'legacy' = 'ok'): void {
  fetchMock.mockImplementation(async (url: string, options: RequestInit = {}) => {
    const method = options.method ?? 'GET';
    if (url.endsWith('/api/groups') && method === 'GET') {
      return jsonResponse({ success: true, data: GROUPS });
    }
    if (url.endsWith('/api/ratios') && method === 'GET') {
      return jsonResponse({ success: true, data: { group_ratio: { 'ViP+Team': 2 } } });
    }
    if (url.endsWith('/api/models/available') && method === 'GET') {
      return jsonResponse({ success: true, data: [{ id: 'deepseek-flash' }, { id: 'qwen-plus' }] });
    }
    if (url.endsWith('/api/groups') && method === 'POST') {
      if (upsert === 'fail') return jsonResponse({ error: '分组名已存在' }, 500);
      return jsonResponse({ success: true, data: { name: 'ok' } });
    }
    if (url.endsWith('/api/groups/default') && method === 'PUT') {
      return jsonResponse({ success: true, data: upsert === 'legacy'
        ? GROUPS[0] : { ...GROUPS[0], ...JSON.parse(String(options.body)) } });
    }
    if (url.endsWith('/api/groups/ViP%2BTeam') && method === 'PUT') {
      return jsonResponse({ success: true, data: { ...GROUPS[1], ...JSON.parse(String(options.body)) } });
    }
    if (url.endsWith('/api/ratios') && method === 'PATCH') {
      return jsonResponse({ success: true, data: {} });
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  });
}

/** 取最近一次写请求的请求体（POST /api/groups 的 payload） */
function lastGroupWriteBody(method = 'POST'): Record<string, unknown> {
  const write = [...fetchMock.mock.calls].reverse().find(
    (c) => (c[1] as RequestInit | undefined)?.method === method,
  );
  expect(write).toBeTruthy();
  return JSON.parse((write![1] as RequestInit).body as string);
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

describe('Groups 样板 — FormDialog 生命周期', () => {
  it('加载分组列表与计费倍率，渲染表格', async () => {
    stubGroupsApi();
    renderGroups();
    await waitFor(() => expect(screen.getByText('ViP+Team')).toBeTruthy());
    expect(screen.getByText('default')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '用户组管理 (2)' })).toBeTruthy();
    // 计费倍率徽章取自 RatioConfig（分组条目上的 ratio 不生效）
    expect(screen.getByText('×2')).toBeTruthy();
  });

  it('新建：空名称校验不提交，错误显示在弹窗内', async () => {
    stubGroupsApi();
    renderGroups();
    await waitFor(() => expect(screen.getByText('ViP+Team')).toBeTruthy());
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
    await waitFor(() => expect(screen.getByText('ViP+Team')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '+ 新建分组' }));
    fireEvent.change(screen.getByPlaceholderText('例如：vip'), { target: { value: 'vip2' } });
    expect((screen.getByRole('radio', { name: '允许全部模型' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: '仅允许所选模型' }));
    const search = screen.getByRole('combobox');
    fireEvent.change(search, { target: { value: 'deep' } });
    fireEvent.mouseDown(await screen.findByRole('option', { name: 'deepseek-flash' }));
    fireEvent.change(search, { target: { value: 'qwen' } });
    fireEvent.mouseDown(screen.getByRole('option', { name: 'qwen-plus' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => (c[1] as RequestInit)?.method === 'POST')).toBe(true));
    expect(lastGroupWriteBody()).toMatchObject({
      name: 'vip2',
      purge_enabled: true,
      ratio: 1,
      allowed_models: ['deepseek-flash', 'qwen-plus'],
      description: '',
    });
    // 提交成功 → 弹窗关闭（FormDialog 生命周期由页面在成功后 onClose）
    await waitFor(() => expect(screen.queryByRole('heading', { name: '新建分组' })).toBeNull());
  });

  it('编辑：保留已有模型，移除最后一个勾选后不会误保存成允许全部', async () => {
    stubGroupsApi();
    renderGroups();
    await screen.findByText('ViP+Team');
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[1]);
    expect((screen.getByRole('radio', { name: '仅允许所选模型' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.mouseDown(screen.getByRole('button', { name: '移除 gpt-4' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('请至少选择一个模型，或明确选择允许全部模型。')).toBeTruthy();
    expect(fetchMock.mock.calls.some((c) => c[1]?.method === 'PUT')).toBe(false);
    fireEvent.click(screen.getByRole('radio', { name: '允许全部模型' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: '编辑分组' })).toBeNull());
    expect(lastGroupWriteBody('PUT').allowed_models).toEqual([]);
    expect(lastGroupWriteBody('PUT')).not.toHaveProperty('gpt_access');
  });

  it('普通组启用限制与套餐组授予权限分别提交，只改本次选择', async () => {
    stubGroupsApi();
    renderGroups();
    await screen.findByText('ViP+Team');
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[0]);
    const gate = screen.getByRole('switch', { name: '限制普通用户使用 GPT' });
    expect(gate.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(gate);
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: '编辑分组' })).toBeNull());
    expect(lastGroupWriteBody('PUT').gpt_access).toBe(false);
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[1]);
    fireEvent.click(screen.getByRole('switch', { name: '套餐解锁 GPT' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: '编辑分组' })).toBeNull());
    expect(lastGroupWriteBody('PUT').gpt_access).toBe(true);
  });

  it('旧后端忽略 GPT 权限字段时不提示成功', async () => {
    stubGroupsApi('legacy');
    renderGroups();
    await screen.findByText('ViP+Team');
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[0]);
    fireEvent.click(screen.getByRole('switch', { name: '限制普通用户使用 GPT' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('服务器未确认 GPT 权限设置。请重新打开分组核对；不要把本次操作当作已生效。')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '编辑分组' })).toBeTruthy();
  });

  it('新建可关闭破甲，编辑已关闭的组可再开启', async () => {
    stubGroupsApi();
    renderGroups();
    await screen.findByText('×2');
    const toggle = () => screen.getByRole('switch', { name: '破甲控制台' });
    fireEvent.click(screen.getByRole('button', { name: '+ 新建分组' }));
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle());
    fireEvent.change(screen.getByPlaceholderText('例如：vip'), { target: { value: 'new' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: '新建分组' })).toBeNull());
    expect(lastGroupWriteBody('POST').purge_enabled).toBe(false);
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[1]);
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle());
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: '编辑分组' })).toBeNull());
    expect(lastGroupWriteBody('PUT').purge_enabled).toBe(true);
  });

  it('新建：提交失败时错误显示在弹窗内且弹窗不关', async () => {
    stubGroupsApi('fail');
    renderGroups();
    await waitFor(() => expect(screen.getByText('ViP+Team')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '+ 新建分组' }));
    fireEvent.change(screen.getByPlaceholderText('例如：vip'), { target: { value: 'dup' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => {
      expect(document.body.querySelector(ERROR_BAR)?.textContent).toContain('分组名已存在');
    });
    // 弹窗保持打开，用户可以改正后重试
    expect(screen.getByRole('heading', { name: '新建分组' })).toBeTruthy();
  });

  it('编辑：保留原大小写标识，只 PUT 更新，不创建新分组', async () => {
    stubGroupsApi();
    renderGroups();
    await waitFor(() => expect(screen.getByText('ViP+Team')).toBeTruthy());
    // 两行各一个「编辑」按钮，取 vip 行（default 在前）
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[1]);
    expect(screen.getByRole('heading', { name: '编辑分组' })).toBeTruthy();
    // 名称与计费倍率都回填（倍率取计费实际生效的 RatioConfig，不是条目上的旧值）
    expect((screen.getByPlaceholderText('例如：vip') as HTMLInputElement).value).toBe('ViP+Team');
    expect((screen.getByPlaceholderText('例如：vip') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByPlaceholderText('1.0') as HTMLInputElement).value).toBe('2');
    fireEvent.change(screen.getByPlaceholderText('例如：vip'), { target: { value: 'vip-pro' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => c[0] === '/api/groups/ViP%2BTeam' && c[1]?.method === 'PUT')).toBe(true));
    expect(lastGroupWriteBody('PUT').name).toBe('ViP+Team');
    expect(fetchMock.mock.calls.some((c) => c[1]?.method === 'POST')).toBe(false);
    await waitFor(() => expect(screen.queryByRole('heading', { name: '编辑分组' })).toBeNull());
  });

  it('keeps an untouched multiplier out of the request when saving group details', async () => {
    stubGroupsApi();
    renderGroups();
    await screen.findByText('×2');
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[1]);
    fireEvent.change(screen.getByPlaceholderText('分组描述'), { target: { value: 'Updated description' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: '编辑分组' })).toBeNull());
    expect(lastGroupWriteBody('PUT').description).toBe('Updated description');
    expect(fetchMock.mock.calls.some((call) => ['PATCH', 'POST'].includes(call[1]?.method))).toBe(false);
  });

  it('only patches the changed group, never the current model ratio map', async () => {
    stubGroupsApi();
    renderGroups();
    await screen.findByText('×2');
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[1]);
    fireEvent.change(screen.getByPlaceholderText('1.0'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: '编辑分组' })).toBeNull());
    const write = fetchMock.mock.calls.find((call) => call[1]?.method === 'PATCH');
    expect(write?.[0]).toBe('/api/ratios');
    expect(JSON.parse(write![1].body)).toEqual({ group_ratio: { 'ViP+Team': { expected: 2, value: 0 } } });
    expect(fetchMock.mock.calls.some((call) => call[1]?.method === 'POST')).toBe(false);
  });

  it('P1-8 倍率读取失败：编辑保存被拒绝，不写分组也不删倍率', async () => {
    // 倍率表 GET 失败（分组列表正常）——旧实现会静默成空表、回填 ×1，
    // 保存时把服务端真实的 vip=×2 倍率 delete 掉（计费口径静默损坏）。
    fetchMock.mockImplementation(async (url: string, options: RequestInit = {}) => {
      const method = options.method ?? 'GET';
      if (url.endsWith('/api/groups') && method === 'GET') {
        return jsonResponse({ success: true, data: GROUPS });
      }
      if (url.endsWith('/api/ratios') && method === 'GET') {
        return jsonResponse({ error: 'ratios unavailable' }, 500);
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    });

    renderGroups();
    await waitFor(() => expect(screen.getByText('ViP+Team')).toBeTruthy());
    // 失败必须可见 + 可重试（不是静默空表）
    await waitFor(() => expect(screen.getByText(/分组倍率读取失败/)).toBeTruthy());
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();

    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[1]);
    // 倍率原值未知：字段锁住且不得回填成 1
    const ratioInput = screen.getByPlaceholderText('1.0') as HTMLInputElement;
    expect(ratioInput.value).toBe('');
    expect(ratioInput.disabled).toBe(true);

    fireEvent.change(screen.getByPlaceholderText('例如：vip'), { target: { value: 'vip-renamed' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(document.body.querySelector(ERROR_BAR)?.textContent).toContain('倍率尚未成功读取');
    });
    // 关键断言：没有任何写请求（尤其没有 PUT /api/ratios 删倍率），弹窗不关
    const writes = fetchMock.mock.calls.filter((c) => {
      const method = (c[1] as RequestInit | undefined)?.method;
      return method === 'POST' || method === 'PATCH' || method === 'PUT';
    });
    expect(writes.length).toBe(0);
    expect(screen.getByRole('heading', { name: '编辑分组' })).toBeTruthy();
  });
});
