/**
 * 模型管理长名布局回归（2026-12-04 审计）：
 * 1. 目录表「上游模型」列是 14.5% 固定宽 + ellipsis，原 title 只有交互提示，
 *    超长模型名被截断后**没有任何地方能看到全名** —— title 首行必须是完整 ID；
 * 2. 覆盖管理弹窗的模型键（.mm-mid）同样被 ellipsis 截断，必须有全名 title。
 *
 * 用真实页面渲染（fetch 层按 api 打桩）而不是只断言样式字符串：
 * 表格结构与关键列（模型 / 映射 / 操作）必须仍在。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AUTH } from '../lib/storage-keys';
import { FILTERS } from '../lib/storage-keys';
import { setFilter } from '../lib/filterMemory';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import ModelManage from './ModelManage';
import { ToastProvider } from '../components/Toast';
import { api } from '../api';
import { i18nReady } from '../i18n';
import type { ManageView } from '../types';

const LONG_ID = 'sn-sensenova-6-8-flash-lite-very-long-name';

const MODEL = {
  provider: 'openai',
  provider_label: 'OpenAI',
  id: LONG_ID,
  enabled: true,
  default_enabled: true,
  sources: [],
  owned_by: 'sensenova',
  capabilities: [],
  aliases: [],
  alias_entries: [],
  model_ratio: 1,
  price: null,
};

const VIEW = {
  providers: [{ id: 'openai', label: 'OpenAI', total: 1, enabled: 1, account: false }],
  models: [MODEL],
  mappings: [],
  mappingsFlat: {},
  unpriced: 1,
} as unknown as ManageView;

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem('i18n_lang', 'zh');
  await i18nReady;
  await i18n.changeLanguage('zh');
  vi.restoreAllMocks();
  vi.spyOn(api, 'listManageModels').mockResolvedValue({ success: true, data: VIEW } as never);
  vi.spyOn(api, 'listModelMeta').mockResolvedValue({
    success: true,
    data: { [LONG_ID]: { owned_by: 'sensenova', context_length: 128000, capabilities: [] } },
  } as never);
});

afterEach(() => cleanup());

function renderPage(
  client = new QueryClient(),
  strict = false,
  initialEntries: string[] = ['/'],
): ReturnType<typeof render> {
  const app = (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={initialEntries}>
        <ToastProvider>
          <ModelManage />
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return render(strict ? <StrictMode>{app}</StrictMode> : app);
}

describe('ModelManage — 长模型名布局', () => {
  it('目录表：模型名单元格 title 首行是完整 ID，关键列仍在', async () => {
    const { container } = renderPage();
    await waitFor(() => expect(container.textContent).toContain(LONG_ID));

    const cell = container.querySelector('.mm-table .mm-c-model .mm-mid') as HTMLElement | null;
    expect(cell).toBeTruthy();
    expect(cell?.textContent).toBe(LONG_ID);
    // 截断只发生在视觉层：title 首行必须是全名（其后才是「点击打开详情」提示）
    expect((cell?.getAttribute('title') ?? '').split('\n')[0]).toBe(LONG_ID);

    // 关键列存在：上游模型 / 模型映射 / 操作（不得为修标题牺牲列或交互入口）
    const heads = [...container.querySelectorAll('.mm-table thead th')].map((th) => th.textContent ?? '');
    expect(heads.join('|')).toContain('上游模型');
    expect(heads.join('|')).toContain('模型映射');
    expect(heads.join('|')).toContain('操作');
  });

  it('keeps free, unpriced, count and token prices distinct in the catalog', async () => {
    const token = { model_name: 'token-row', input_price: 0.001, output_price: 1000, price_type: 'token' };
    vi.mocked(api.listManageModels).mockResolvedValue({
      success: true,
      data: {
        ...VIEW,
        models: [
          { ...MODEL, id: 'no-price-fixture', price: null },
          { ...MODEL, id: 'free-fixture', price: { ...token, input_price: 0, output_price: 0 } },
          { ...MODEL, id: 'call-fixture', price: { ...token, price_type: 'count', input_price: 0.25 } },
          { ...MODEL, id: 'token-fixture', price: token },
        ],
      } as ManageView,
    } as never);
    const { container } = renderPage();
    const priceCell = (id: string) => Array.from(container.querySelectorAll('.mm-table tbody tr'))
      .find((row) => row.querySelector('.mm-mid')?.textContent === id)
      ?.querySelector('.mm-c-price');
    await waitFor(() => expect(priceCell('token-fixture')).toBeTruthy());
    expect(priceCell('no-price-fixture')?.textContent).toBe('未定价');
    expect(priceCell('free-fixture')?.textContent).toBe('免费');
    expect(priceCell('call-fixture')?.textContent).toBe('¥0.25/次');
    expect(priceCell('token-fixture')?.textContent).toBe('¥0.001/¥1000.00');
    expect(priceCell('token-fixture')?.getAttribute('title')).toContain('0.001 / 1000');
    expect(priceCell('call-fixture')?.getAttribute('title')).not.toContain('0.25 / 1000');
    expect(priceCell('token-fixture')?.getAttribute('role')).toBeNull();
    expect(screen.queryByRole('button', { name: /编辑定价|删除定价/ })).toBeNull();
  });

  it.each([
    { success: false, data: VIEW },
    { success: true, truncated: true, data: VIEW },
    { success: true, data: { ...VIEW, models: [{ ...MODEL, sources: [null] }] } },
    { success: true, data: { ...VIEW, models: [{ ...MODEL, aliases: [2] }] } },
    { success: true, data: { ...VIEW, models: [{ ...MODEL, aliases: undefined }] } },
  ])('拒绝将不完整或无效的目录响应显示为可用模型', async (response) => {
    vi.mocked(api.listManageModels).mockResolvedValueOnce(response as never);
    const { container } = renderPage();
    await screen.findByRole('button', { name: '重试' });
    expect(container.querySelector('.mm-table .mm-c-model .mm-mid')).toBeNull();
  });

  it('较晚完成的旧目录响应不会覆盖当前目录', async () => {
    let finishOld!: (value: Awaited<ReturnType<typeof api.listManageModels>>) => void;
    vi.mocked(api.listManageModels).mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
    const { container } = renderPage(new QueryClient(), true);
    const catalogId = () => container.querySelector('.mm-table .mm-c-model .mm-mid')?.textContent;
    await waitFor(() => expect(catalogId()).toBe(LONG_ID));
    expect(vi.mocked(api.listManageModels).mock.calls[0]?.[0]?.aborted).toBe(true);
    await act(async () => finishOld({
      success: true, data: { ...VIEW, models: [{ ...MODEL, id: 'older-snapshot' }] } as ManageView,
    }));
    expect(catalogId()).toBe(LONG_ID);
    expect(screen.queryByText('older-snapshot')).toBeNull();
  });

  it('覆盖管理弹窗：长模型键同样带全名 title', async () => {
    const { container } = renderPage();
    await waitFor(() => expect(container.textContent).toContain(LONG_ID));

    fireEvent.click(screen.getByRole('button', { name: '覆盖管理' }));
    const span = await waitFor(() => {
      const el = document.querySelector('.mm-overrides-table .mm-mid') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    expect(span.getAttribute('title')).toBe(LONG_ID);
    expect(span.textContent).toBe(LONG_ID);
  });
});

describe('ModelManage — mapping pricing impact', () => {
  const old = 'old+model';
  const next = 'proposed/alias';
  const key = ['pricing', 'catalog'];
  const cachedEntry = (sales_model: string, price_status: string, relationships: object[] = []) => ({
    sales_model, price_status, coverage: 'saved_declared_channels_only', relationships,
  });
  async function editAlias(client: QueryClient) {
    localStorage.setItem(AUTH.ROLE, 'admin');
    const data = {
      ...VIEW,
      models: [{ ...MODEL, aliases: [old], alias_entries: [
        { alias: old, target: LONG_ID, enabled: false },
      ] }],
    };
    vi.mocked(api.listManageModels).mockResolvedValue({ success: true, data });
    renderPage(client);
    fireEvent.doubleClick(await screen.findByTitle('点击复制对外名；双击编辑映射'));
    return within(await screen.findByRole('dialog'));
  }

  it('shows exact old and proposed statuses without reads or price writes, preserving mapping flow', async () => {
    const client = new QueryClient();
    client.setQueryData(key, { success: true, data: [], sales_catalog: [
      cachedEntry(old, 'priced', [{ state: 'candidate', provider: 'openai', upstream_model: LONG_ID }]),
      cachedEntry(next.toUpperCase(), 'free'),
      cachedEntry(next, 'pending'),
    ] });
    const list = vi.spyOn(api, 'listPricingCatalog');
    const save = vi.spyOn(api, 'setModelAlias').mockResolvedValue({ success: true, data: VIEW });
    const modal = await editAlias(client);
    fireEvent.change(modal.getByPlaceholderText('gpt-4o'), { target: { value: next } });
    const impact = within(modal.getByRole('region', { name: '映射保存前核对' }));
    expect(impact.getByRole('link', { name: '已定价' }).getAttribute('href')).toBe('/pricing?model=old%2Bmodel');
    expect(impact.getByRole('link', { name: '未定价' }).getAttribute('href')).toBe('/pricing?model=proposed%2Falias');
    expect(impact.getByText('快照已有同目标的候选渠道')).toBeTruthy();
    expect(impact.queryByText('免费')).toBeNull();
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(modal.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(client.getQueryState(key)?.isInvalidated).toBe(true));
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(next, LONG_ID, undefined, undefined);
    expect(list).not.toHaveBeenCalled();
  });

  it('treats an invalidated catalog as unknown, not pending, free or a route prediction', async () => {
    const client = new QueryClient();
    client.setQueryData(key, { sales_catalog: [cachedEntry(old, 'free')] });
    await client.invalidateQueries({ queryKey: key });
    const modal = await editAlias(client);
    const impact = within(modal.getByRole('region', { name: '映射保存前核对' }));
    expect(impact.getAllByRole('link', { name: '售价状态未知' })).toHaveLength(2);
    expect(impact.queryByText('免费')).toBeNull();
    expect(impact.queryByText('快照已有同目标的候选渠道')).toBeNull();
  });
});

it('opens exact sales pricing for each mapping, including a disabled alias', async () => {
  const alias = 'sale/family+pro';
  vi.mocked(api.listManageModels).mockResolvedValue({
    success: true, data: { ...VIEW, models: [{ ...MODEL, default_enabled: true,
      sources: [{ kind: 'channel', channel_id: 'ch-1', name: 'Channel One' }],
      aliases: [alias], alias_entries: [{ alias, target: LONG_ID, enabled: false }],
    }, { ...MODEL, id: 'unattached-default' }] },
  } as never);
  renderPage();
  const defaultLink = await screen.findByRole('link', { name: `查看「${LONG_ID}」的销售定价` });
  expect(defaultLink.getAttribute('href')).toBe(`/pricing?model=${encodeURIComponent(LONG_ID)}`);
  expect(screen.getByRole('link', { name: `查看「${alias}」的销售定价` }).getAttribute('href'))
    .toBe('/pricing?model=sale%2Ffamily%2Bpro');
  expect(screen.getByTitle('查看「sale/family+pro」的销售定价').getAttribute('href'))
    .toBe('/pricing?model=sale%2Ffamily%2Bpro');
  expect(screen.queryByRole('link', { name: '查看「unattached-default」的销售定价' })).toBeNull();
});

it('does not describe explicitly disabled bindings as pass-through', async () => {
  vi.mocked(api.listManageModels).mockResolvedValue({
    success: true,
    data: { ...VIEW, models: [{ ...MODEL, default_enabled: false, enabled: false,
      aliases: ['disabled-sale'], alias_entries: [{ alias: 'disabled-sale', target: LONG_ID, enabled: false }],
    }] },
  } as never);
  const { container } = renderPage();
  await waitFor(() => expect(container.querySelector('.mm-binding-default.is-off')).toBeTruthy());
  expect(container.querySelector('.mm-binding-default.is-off')?.getAttribute('title'))
    .toContain('此供应商的默认绑定已关闭；其他已启用的映射不受影响');
  const offAlias = [...container.querySelectorAll('.mm-alias.is-off')]
    .find(node => !node.classList.contains('mm-binding-default'));
  expect(offAlias?.getAttribute('title')).toContain('此映射已停用，不会通过此映射转发');
  expect(offAlias?.getAttribute('title')).not.toContain('透传');
});

describe('ModelManage — catalog filters', () => {
  const priced = (name: string) => ({
    model_name: name, input_price: 1, output_price: 2, price_type: 'token',
  });
  const FILTER_VIEW = {
    providers: [
      { id: 'openai', label: 'OpenAI', total: 2, enabled: 2, account: false },
      { id: 'anthropic', label: 'Anthropic', total: 1, enabled: 0, account: false },
      { id: 'gemini', label: 'Gemini', total: 1, enabled: 1, account: false },
    ],
    models: [
      {
        ...MODEL,
        provider: 'openai', provider_label: 'OpenAI', id: 'GLM-4.7-Flash',
        enabled: true, default_enabled: true, visibility: 'shown', model_ratio: 2,
        price: priced('GLM-4.7-Flash'), aliases: ['Fast-Alias'],
        alias_entries: [{ alias: 'Fast-Alias', target: 'GLM-4.7-Flash', enabled: true }],
        sources: [{ kind: 'channel', channel_id: 'ch-1', name: 'Channel One' }],
      },
      {
        ...MODEL,
        provider: 'anthropic', provider_label: 'Anthropic', id: 'disabled-model',
        enabled: false, default_enabled: false, visibility: 'shown', model_ratio: 1,
        price: null, aliases: [], alias_entries: [],
        sources: [{ kind: 'channel', channel_id: 'ch-2', name: 'Channel Two' }],
      },
      {
        ...MODEL,
        provider: 'openai', provider_label: 'OpenAI', id: 'undeclared-model',
        enabled: true, default_enabled: true, model_ratio: 0.5,
        price: priced('undeclared-model'), aliases: [], alias_entries: [],
        sources: [{ kind: 'channel', channel_id: 'ch-1', name: 'Channel One' }],
      },
      {
        ...MODEL,
        provider: 'gemini', provider_label: 'Gemini', id: 'hidden-model',
        enabled: true, default_enabled: true, visibility: 'hidden', model_ratio: 1,
        price: priced('hidden-model'), aliases: [], alias_entries: [],
        sources: [{ kind: 'channel', channel_id: 'ch-3', name: 'Channel Three' }],
      },
    ],
    mappings: [],
    mappingsFlat: {},
    unpriced: 1,
  } as unknown as ManageView;

  const rowIds = (container: HTMLElement): string[] =>
    Array.from(container.querySelectorAll('.mm-table .mm-c-model .mm-mid'))
      .map((node) => node.textContent ?? '')
      .sort();

  async function renderFilterView() {
    vi.mocked(api.listManageModels).mockResolvedValue({ success: true, data: FILTER_VIEW } as never);
    const result = renderPage();
    await waitFor(() => expect(rowIds(result.container)).toEqual(['GLM-4.7-Flash', 'disabled-model', 'undeclared-model']));
    return result;
  }

  it('exact model links match case-insensitive IDs and aliases without partial matches', async () => {
    vi.mocked(api.listManageModels).mockResolvedValue({ success: true, data: FILTER_VIEW } as never);
    const lower = renderPage(new QueryClient(), false, ['/model-manage?model=glm-4.7-flash']);
    await waitFor(() => expect(rowIds(lower.container)).toEqual(['GLM-4.7-Flash']));
    cleanup();

    const alias = renderPage(new QueryClient(), false, ['/model-manage?model=fast-alias']);
    await waitFor(() => expect(rowIds(alias.container)).toEqual(['GLM-4.7-Flash']));
    cleanup();

    const partial = renderPage(new QueryClient(), false, ['/model-manage?model=glm-4.7']);
    await waitFor(() => expect(screen.getByText('没有匹配「glm-4.7」的模型')).toBeTruthy());
    expect(rowIds(partial.container)).toEqual([]);
  });

  it('fills each filter through the same scope and keeps the channel control aligned', async () => {
    const { container } = await renderFilterView();

    const stateTabs = within(screen.getByRole('tablist', { name: '状态筛选' }));
    fireEvent.click(stateTabs.getByRole('button', { name: '已禁用' }));
    expect(rowIds(container)).toEqual(['disabled-model']);
    fireEvent.click(stateTabs.getByRole('button', { name: '有映射' }));
    expect(rowIds(container)).toEqual(['GLM-4.7-Flash']);
    fireEvent.click(stateTabs.getByRole('button', { name: '全部' }));

    const priceSelect = screen.getByLabelText('定价筛选');
    fireEvent.change(priceSelect, { target: { value: 'unpriced' } });
    expect(rowIds(container)).toEqual(['disabled-model']);
    fireEvent.change(priceSelect, { target: { value: 'priced' } });
    expect(rowIds(container)).toEqual(['GLM-4.7-Flash', 'undeclared-model']);
    fireEvent.change(priceSelect, { target: { value: 'all' } });

    const visibilityTabs = within(screen.getByRole('tablist', { name: '可见性筛选' }));
    fireEvent.click(visibilityTabs.getByRole('button', { name: '全部' }));
    expect(rowIds(container)).toEqual(['GLM-4.7-Flash', 'disabled-model', 'hidden-model', 'undeclared-model']);
    fireEvent.click(visibilityTabs.getByRole('button', { name: '不展示' }));
    expect(rowIds(container)).toEqual(['hidden-model']);
    fireEvent.click(visibilityTabs.getByRole('button', { name: '未声明' }));
    expect(rowIds(container)).toEqual(['undeclared-model']);
    fireEvent.click(visibilityTabs.getByRole('button', { name: '可见' }));

    const channelSelect = screen.getByLabelText('供应商筛选');
    fireEvent.change(channelSelect, { target: { value: 'ch-2' } });
    await waitFor(() => expect(rowIds(container)).toEqual(['disabled-model']));
    expect(container.querySelector('.mm-title-name')?.textContent).toBe('Channel Two');
    expect(container.querySelector('.mm-rail-item.active .mm-rail-name')?.textContent).toBe('Channel Two');
    fireEvent.change(channelSelect, { target: { value: 'all' } });
    await waitFor(() => expect(container.querySelector('.mm-title-name')?.textContent).toBe('全部'));
  });

  it('falls back to safe defaults when stored filter values are invalid', async () => {
    localStorage.setItem('aigx-mm-filters', JSON.stringify({
      state: 'enabled', visibility: 'broken', price: 'free',
      source: 'weird', sort: 'bogus', navKey: 'all', query: '',
    }));
    const { container } = await renderFilterView();
    expect(rowIds(container)).toEqual(['GLM-4.7-Flash', 'disabled-model', 'undeclared-model']);
    const persisted = JSON.parse(localStorage.getItem('aigx-mm-filters') || '{}') as Record<string, string>;
    expect(persisted.state).toBe('all');
    expect(persisted.visibility).toBe('visible');
    expect(persisted.price).toBe('all');
    expect(persisted.sort).toBe('default');
  });
});

describe('ModelManage — provider rail unpriced counts', () => {
  it('shows unpriced counts per provider and in the mobile summary from real model data', async () => {
    vi.mocked(api.listManageModels).mockResolvedValue({
      success: true,
      data: {
        ...VIEW,
        models: [
          { ...MODEL, id: 'priced-via-channel', price: null, sources: [{ kind: 'channel', channel_id: 'ch-1', name: 'lxchat-glm' }] },
          { ...MODEL, id: 'free-model', price: { model_name: 'free-model', input_price: 0, output_price: 0, price_type: 'token' },
            sources: [{ kind: 'channel', channel_id: 'ch-1', name: 'lxchat-glm' }] },
        ],
        unpriced: 1,
      } as ManageView,
    } as never);
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector('.mm-rail-warn')?.textContent).toBe('1'));
    const channelItem = [...container.querySelectorAll('.mm-rail-item')]
      .find((el) => el.textContent?.includes('lxchat-glm')) as HTMLElement | undefined;
    expect(channelItem).toBeTruthy();
    expect(channelItem?.querySelector('.mm-rail-warn')?.textContent).toBe('1');
    expect(channelItem?.getAttribute('title')).toContain('其中 1 个未定价');
    expect(channelItem?.querySelector('.mm-rail-count')?.textContent).toBe('2');
    expect(container.querySelector('.mm-rail-summary-meta')?.textContent).toContain('个模型');
    expect(container.querySelector('.mm-rail-summary-meta')?.textContent).toContain('未定价 1');
  });
});

describe('ModelManage — 定价倍率弹窗（对齐 Agent2API 标题栏「计价倍率」按钮）', () => {
  it('仅选中某家供应商时显示「定价倍率」按钮，点击打开走真实倍率配置的弹窗', async () => {
    vi.spyOn(api, 'getRatios').mockResolvedValue({
      success: true,
      data: { model_ratio: {}, group_ratio: {} },
    } as never);
    vi.spyOn(api, 'listPrices').mockResolvedValue({ success: true, data: [] } as never);

    // 全部视图：按钮不出现
    renderPage();
    await waitFor(() => expect(screen.queryByText('定价倍率')).toBeNull());
    cleanup();

    // 选中某渠道供应商：按钮出现，点击打开弹窗（RatioPanel 真实组件）
    setFilter(FILTERS.MODELS, { navKey: 'ch:ch-1' });
    const app = (
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/model-manage?tab=catalog']}>
          <ToastProvider>
            <ModelManage />
          </ToastProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );
    render(app);
    await waitFor(() => expect(screen.getByText('定价倍率')).toBeTruthy());
    fireEvent.click(screen.getByText('定价倍率'));
    // 弹窗打开后 RatioPanel 挂载（加载真实倍率接口）
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    expect(await api.getRatios).toHaveBeenCalled();
  });
});
