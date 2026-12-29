/**
 * 路由页骨架回归（v1.0.93 起对齐 A2A 工作台形态）。
 *
 * 钉住三件事：
 * 1. **模式分段 + 配置 rail**：顶部「路由配置 / 请求回放」两段；配置模式下
 *    左栏 rail = 全局默认 / 错误处理 / 压缩上下文 / 图片兼容 / 标题生成
 *    （特殊三项来自 SPECIAL_RAIL），且切走再切回不丢未保存的档案草稿
 *    （草稿存页面 state、切 rail 只是不渲染，不是重置）。
 * 2. **回放模式**：切到「请求回放」呈现最近请求列表；时间窗切 30 分钟用
 *    新 minutes 重新请求 /routing/flow。
 * 3. 既有能力面（分层档案 / 三态控件）在新 rail 下仍原样可用。
 *
 * mock 按后端 serde 的真实形状构造（RoutingProfiles 三层、字段全 Option），
 * 页面必须在该形状下不崩 —— 本仓出过
 * 「界面假定的形状与真实投影不匹配」的事故（#31）。
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, within, act } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';

const copyText = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock('../lib/clipboard', () => ({ copyText }));

const apiMock = vi.hoisted(() => ({
  getRoutingPolicy: vi.fn(),
  saveRoutingEnabled: vi.fn(),
  saveRoutingProfiles: vi.fn(),
  getRoutingProfilesHistory: vi.fn(),
  restoreRoutingProfiles: vi.fn(),
  saveRoutingPolicy: vi.fn(),
  getRoutingDefaults: vi.fn(),
  getRoutingQueue: vi.fn(),
  previewRouting: vi.fn(),
  getRouteReplay: vi.fn(),
  getRouteSticky: vi.fn(),
  clearRouteSticky: vi.fn(),
  // 本波新增（rail 工作台 / 特殊面板）
  getRoutingWorkspace: vi.fn(),
  getRoutingFlow: vi.fn(),
  getRoutingTrace: vi.fn(),
  getRoutingTraceRequest: vi.fn(),
  getCompactRoutes: vi.fn(),
  saveCompactRoutes: vi.fn(),
  getTitleRoutes: vi.fn(),
  saveTitleRoutes: vi.fn(),
  getVisionCompatibility: vi.fn(),
  saveVisionCompatibility: vi.fn(),
  // v1.0.93 错误处理面板
  getRoutingErrors: vi.fn(),
  saveRoutingErrors: vi.fn(),
  // 请求回放模式：左栏「最近请求」走 requestLogs 列表端点
  listRequestLogs: vi.fn(),
  // 画布「流动」的数据源（GET /api/logs/inflight）
  listInflightRequests: vi.fn(),
  // 账号组（右列）：渠道列表 + 启停
  listChannels: vi.fn(),
  listManageModels: vi.fn(),
  patchChannel: vi.fn(),
}));
vi.mock('../api', () => ({ api: apiMock }));
vi.mock('../components/Toast', () => ({
  useToast: () => (): void => undefined,
  ToastProvider: ({ children }: { children: ReactElement }) => children,
}));

vi.mock('./ProxyPool', () => ({
  default: () => <h2>出口代理列表</h2>,
}));

import Routing from './Routing';

function renderRouting(path = '/routing') {
  return render(<MemoryRouter initialEntries={[path]}><Routing /></MemoryRouter>);
}

const POLICY = {
  success: true,
  data: {
    strategy: 'weighted',
    sticky: 'auto',
    breaker: { enabled: false, threshold: 5, cooldown_secs: 30, success_threshold: 2 },
    scheduler_weights: { health_weight: 0.4, cost_weight: 0.4, rpm_weight: 0.2 },
    enabled: true,
    revision: 'r1',
    profiles: {
      global: {
        scope: {
          provider_scope: 'all',
          providers: [],
          disabled_providers: [],
        },
        strategy: null,
        sticky: null,
        needs: null,
        default_group: null,
      },
      models: {
        'gpt-4o': {
          scope: null,
          strategy: 'ranked',
          sticky: null,
          needs: { tools: true, images: false, video: false },
          default_group: 'g1',
        },
      },
      groups: [
        {
          id: 'g1',
          name: '快速组',
          model: '',
          strategy: 'round_robin',
          sticky: 'session',
          members: [
            { provider: 'openai', model: 'gpt-4o-2024-08-06', included: true },
          ],
        },
      ],
    },
  },
};

const FLOW = {
  success: true,
  data: {
    available: true,
    entries: [],
    matched: 0,
    models: [],
    paths: [],
    pathCount: 0,
    requests: 0,
    running: 0,
    sessions: 0,
    now: 0,
    since: 0,
  },
};

/** flow 端点回执（detail=requests / detail=models 共用一份形状：loader 各取所需）。 */
const flowReply = (data: Record<string, unknown> = {}) => ({
  success: true,
  data: { available: true, entries: [], matched: 0, models: [], ...data },
});

/** 只数 `detail=requests` 的调用（`detail=models` 的候选拉取不算）。 */
const requestFlowCalls = () =>
  apiMock.getRoutingFlow.mock.calls.filter(([q]) => q && q.detail === 'requests');

const TRACE = { success: true, data: { available: true, entries: [], matched: 0 } };

describe('Routing 页冒烟', () => {
  beforeEach(() => {
    localStorage.clear();
    Object.values(apiMock).forEach((f) => f.mockReset());
    apiMock.getRoutingPolicy.mockResolvedValue(POLICY);
    apiMock.getRoutingProfilesHistory.mockResolvedValue({ success: true, data: { revision: 'r1', previous: null } });
    apiMock.getRoutingDefaults.mockResolvedValue(POLICY);
    apiMock.getRouteReplay.mockResolvedValue({ success: true, data: null });
    apiMock.getRouteSticky.mockResolvedValue({
      success: true,
      data: { entries: [], total: 0, truncated: false, now: 0, sticky: 'auto' },
    });
    apiMock.getRoutingQueue.mockResolvedValue({
      success: true,
      data: {
        strategy: 'ranked',
        sticky: 'auto',
        model: 'gpt-4o',
        pickedId: 'c1',
        ordered: [{ id: 'c1', name: '渠道一', provider: 'openai', state: 'closed' }],
        blocked: [],
        profilesEnabled: true,
        appliedLayers: ['global', 'model'],
        skipped: { provider_not_allowed: 2, provider_disabled: 0 },
      },
    });
    apiMock.getRoutingWorkspace.mockResolvedValue({
      success: true,
      data: { model: null, customized: false, models: [], configuredModels: [], queue: {} },
    });
    apiMock.getRoutingFlow.mockResolvedValue(FLOW);
    apiMock.getRoutingTrace.mockResolvedValue(TRACE);
    apiMock.getRoutingErrors.mockResolvedValue({ success: true, data: { rules: [] } });
    apiMock.listRequestLogs.mockResolvedValue({ success: true, data: [] });
    apiMock.listInflightRequests.mockResolvedValue({ success: true, total: 0, data: [] });
    apiMock.listChannels.mockResolvedValue({ success: true, page: 1, page_size: 0, total: 0, data: [] });
    apiMock.listManageModels.mockResolvedValue({ success: true, truncated: false, data: { models: [] } });
    apiMock.patchChannel.mockResolvedValue({ success: true, data: {} });
  });
  afterEach(() => cleanup());

  /** 模式分段按钮（顶部 tablist）：按可见文本找。 */
  const modeButton = (container: HTMLElement, label: string): HTMLElement => {
    const found = Array.from(container.querySelectorAll<HTMLElement>('.rt-mode-btn')).find(
      (el) => el.textContent?.trim().includes(label),
    );
    if (!found) throw new Error(`mode button not found: ${label}`);
    return found;
  };
  /** 左栏 rail 按钮：按可见文本找（计数徽标在 .rt-nav-count，不参与匹配） */
  const railButton = (container: HTMLElement, label: string): HTMLElement => {
    const found = Array.from(container.querySelectorAll<HTMLElement>('.rt-nav-item')).find(
      (el) => el.querySelector('.rt-nav-label')?.textContent?.trim() === label,
    );
    if (!found) throw new Error(`rail item not found: ${label}`);
    return found;
  };

  it('能从旧版回放链接切回路由配置', async () => {
    const { container } = renderRouting('/routing?tab=replay');
    expect(modeButton(container, '请求回放').getAttribute('aria-selected')).toBe('true');
    fireEvent.click(modeButton(container, '路由配置'));
    await waitFor(() => expect(modeButton(container, '路由配置').getAttribute('aria-selected')).toBe('true'));
  });

  it('从仪表盘链接直达指定请求，不自动切到更新的请求', async () => {
    apiMock.getRoutingFlow.mockResolvedValue(flowReply({
      entries: [{ id: 'newer-request', model: 'gpt-4o', status: 200, ts: 1_700_000_000_000 }],
      matched: 1,
    }));
    apiMock.getRouteReplay.mockResolvedValue({ data: null });

    const { container } = renderRouting('/routing?request=dashboard-log');
    await waitFor(() => expect(requestFlowCalls().length).toBeGreaterThan(0));
    expect(modeButton(container, '请求回放').getAttribute('aria-selected')).toBe('true');
    await waitFor(() => expect(apiMock.getRouteReplay).toHaveBeenCalledWith('dashboard-log'));
    expect(apiMock.getRouteReplay).not.toHaveBeenCalledWith('newer-request');
  });

  it('回放深链只读历史；主动对比才读取对应模型的当前配置', async () => {
    apiMock.getRouteReplay.mockResolvedValue({
      success: true,
      data: {
        request_id: 'isolated-replay',
        model: 'actual-upstream',
        origin_model: 'user-alias',
        selected_channel: 'stored-channel',
      },
    });
    const { container } = renderRouting('/routing?request=isolated-replay');
    await screen.findByRole('heading', { name: 'user-alias' });
    expect(apiMock.getRouteReplay.mock.calls).toEqual([['isolated-replay']]);
    expect(apiMock.getRoutingPolicy).not.toHaveBeenCalled();
    expect(apiMock.getRoutingProfilesHistory).not.toHaveBeenCalled();
    expect(apiMock.getRoutingWorkspace).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('查看已保存的路由明细'));
    expect(apiMock.getRoutingWorkspace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '对比当前配置' }));
    await screen.findByRole('dialog', { name: '当时配置与当前配置' });
    expect(apiMock.getRoutingWorkspace.mock.calls).toEqual([['user-alias']]);
    expect(apiMock.getRoutingPolicy).not.toHaveBeenCalled();
    expect(apiMock.getRoutingProfilesHistory).not.toHaveBeenCalled();
    expect(apiMock.getRouteReplay).toHaveBeenCalledTimes(1);

    fireEvent.click(modeButton(container, '路由配置'));
    await screen.findByText('分层档案');
    await waitFor(() => expect(apiMock.getRoutingProfilesHistory).toHaveBeenCalledTimes(1));
    expect(apiMock.getRoutingPolicy).toHaveBeenCalledTimes(1);
  });

  it('配置读取在切到回放后才完成，不提前读取档案记录，回来不重复读取', async () => {
    let finishPolicy!: (value: typeof POLICY) => void;
    let finishHistory!: (value: { success: boolean; data: { revision: string; previous: null } }) => void;
    apiMock.getRoutingPolicy.mockImplementationOnce(() => new Promise((resolve) => { finishPolicy = resolve; }));
    apiMock.getRoutingProfilesHistory.mockImplementationOnce(() => new Promise((resolve) => { finishHistory = resolve; }));
    const { container } = renderRouting();

    fireEvent.click(modeButton(container, '请求回放'));
    await screen.findByText('暂无可回放的请求');
    await act(async () => finishPolicy(POLICY));
    expect(apiMock.getRoutingProfilesHistory).not.toHaveBeenCalled();

    fireEvent.click(modeButton(container, '路由配置'));
    await waitFor(() => expect(apiMock.getRoutingProfilesHistory).toHaveBeenCalledTimes(1));
    fireEvent.click(modeButton(container, '请求回放'));
    await act(async () => finishHistory({ success: true, data: { revision: 'r1', previous: null } }));
    fireEvent.click(modeButton(container, '路由配置'));
    await screen.findByText('分层档案');

    expect(apiMock.getRoutingPolicy).toHaveBeenCalledTimes(1);
    expect(apiMock.getRoutingProfilesHistory).toHaveBeenCalledTimes(1);
    expect(apiMock.saveRoutingProfiles).not.toHaveBeenCalled();
  });

  it('回放不显示之前配置读取的错误，切回配置仍可看到错误', async () => {
    let failPolicy!: (reason: Error) => void;
    apiMock.getRoutingPolicy.mockImplementationOnce(() => new Promise((_, reject) => { failPolicy = reject; }));
    const { container } = renderRouting();
    fireEvent.click(modeButton(container, '请求回放'));
    await act(async () => failPolicy(new Error('读取路由配置失败：测试')));
    expect(screen.queryByText('读取路由配置失败：测试')).toBeNull();
    fireEvent.click(modeButton(container, '路由配置'));
    expect((await screen.findByRole('alert')).textContent).toContain('读取路由配置失败：测试');
  });

  it('按 URL 回放、复制链接、历史前后退和手动查询都使用同一条请求', async () => {
    function HistoryControls() {
      const location = useLocation();
      const navigate = useNavigate();
      return (
        <>
          <output aria-label="Current URL">{location.search}{location.hash}</output>
          <button onClick={() => navigate(-1)}>Back</button>
          <button onClick={() => navigate(1)}>Forward</button>
        </>
      );
    }
    apiMock.getRoutingFlow.mockResolvedValue(flowReply({
      entries: [{ id: 'row/log', model: 'Recent model', status: 200, ts: 1_700_000_000_000 }],
      matched: 1,
    }));
    apiMock.getRouteReplay.mockImplementation((id: string) =>
      Promise.resolve({ success: true, data: { request_id: id, model: id, selected_channel: 'provider' } }),
    );
    render(
      <MemoryRouter initialEntries={['/routing?from=dashboard&request=linked#section']}>
        <Routing /><HistoryControls />
      </MemoryRouter>,
    );
    const current = () => screen.getByLabelText('Current URL').textContent;
    expect(await screen.findByRole('heading', { name: 'linked' })).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: /Recent model/ }));
    expect(await screen.findByRole('heading', { name: 'row/log' })).toBeTruthy();
    expect(current()).toBe('?from=dashboard&request=row%2Flog#section');
    fireEvent.click(screen.getByRole('button', { name: '复制回放链接' }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith(`${window.location.origin}/routing?request=row%2Flog`));

    fireEvent.click(screen.getByRole('button', { name: '重新选择请求' }));
    const input = await screen.findByLabelText('请求 ID');
    expect(current()).toBe('?from=dashboard&routingReplay=choose#section');
    fireEvent.change(input, { target: { value: 'paste?id=A B' } });
    fireEvent.submit(input.closest('form')!);
    expect(await screen.findByRole('heading', { name: 'paste?id=A B' })).toBeTruthy();
    expect(current()).toBe('?from=dashboard&request=paste%3Fid%3DA+B#section');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect((await screen.findByLabelText<HTMLInputElement>('请求 ID')).value).toBe('paste?id=A B');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByRole('heading', { name: 'row/log' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByRole('heading', { name: 'linked' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Forward' }));
    expect(await screen.findByRole('heading', { name: 'row/log' })).toBeTruthy();
  });

  it.each([
    ['channel=channel-A&channel=channel-A&account=duplicate', false, ''],
    ['channel=channel-A&account=duplicate', true, ''],
    ['channel=missing&account=invalid', false, ''],
    ['account=one', false, '00000000-0000-4000-8000-000000000001'],
    ['', false, ''],
  ] as const)('validates plugin route deep-link hints (%s)', async (query, autoOpen, expectedAccount) => {
    const id = '00000000-0000-4000-8000-000000000001';
    const other = '00000000-0000-4000-8000-000000000002';
    const candidate = { public_model:'hint-fixture', model_id:'upstream', account_id:id, plugin_id:'workbuddy',
      plugin_version:'1.2', channel_id:'channel-A', channel_name:'测试渠道', eligible:true, reason:'eligible' };
    const network = { route_version:1, runner_ready:true, models:[{public_model:'hint-fixture', candidates:[candidate]}],
      channels:[{channel_id:'channel-A', name:'测试渠道', mode:'ordinary', revision:1, accounts:[]}] };
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => new Response(JSON.stringify({
      success:true, data: String(input).endsWith('/pre-enrollments')
        ? {accounts:[{id,status:'pre_enrolled',source_lock:{id:'workbuddy',version:'1.2'}}]} : {network},
    })));
    try {
      const hints = query.replace('account=duplicate', `account=${id}&account=${other}`).replace('account=one', `account=${id}`);
      renderRouting(`/routing?tab=plugins${hints ? '&' + hints : ''}`);
      await screen.findByText(/账号：workbuddy@1.2/);
      if (autoOpen) expect(await screen.findByRole('group', {name:'配置路由渠道'})).toBeTruthy();
      else {
        expect(screen.queryByRole('group', {name:'配置路由渠道'})).toBeNull();
        fireEvent.click(screen.getByRole('button',{name:'编辑该渠道'}));
      }
      expect(await screen.findByRole('option',{name:/workbuddy@1.2/})).toBeTruthy();
      expect(screen.getByRole<HTMLSelectElement>('combobox',{name:'选择账号'}).value).toBe(expectedAccount);
      expect(fetcher.mock.calls.some(([, options]) => !!options?.method && options.method !== 'GET')).toBe(false);
    } finally { fetcher.mockRestore(); }
  });

  it('插件别名直达：按服务端区分账号候选，选择已有账号，带上真实版本保存', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const other = '00000000-0000-4000-8000-000000000002';
    const channel = {channel_id:'channel-A', name:'工作账号', mode:'ordinary', revision:7, accounts:[
      {account_id:id, role:'primary', priority:10, weight:1, available:true, account_status:'pre_enrolled', reason:null}
    ]};
    const candidate = { public_model:'shared-alias', model_id:'upstream/123', account_id:id, plugin_id:'WorkBuddy', plugin_version:'1.2',
      channel_id:'channel-A', channel_name:'工作账号', eligible:true, reason:'eligible' };
    const network = { route_version:11, runner_ready:true, channels:[channel], models:[{public_model:'shared-alias', candidates:[
      candidate,{...candidate, account_id:other, eligible:false,reason:'runner_unavailable'},
      {...candidate, account_id:'invalid-id', eligible:false,reason:'account_revoked'}
    ]}] };
    const fetcher = vi.spyOn(globalThis,'fetch').mockImplementation(async (input) => {
      const data = String(input).endsWith('/preview') ? {impact:{kind:'draft_impact',scope:'plugin_routes_only',channel_id:'channel-A',base_channel_revision:7,base_route_version:11,impact_token:'c'.repeat(64),changed_models:[
        {public_model:'shared-alias',before_eligible_count:1,after_eligible_count:2,lost_last_eligible_plugin_route:false,candidates:[
          {...candidate,role:'primary'},{...candidate,model_id:'different',account_id:other,role:'backup'}]}
      ]}} : String(input).endsWith('/pre-enrollments') ? {accounts:[
        {id, status:'pre_enrolled', source_lock:{id:'workbuddy', version:'1.2'}},
        {id:other, status:'pre_enrolled', source_lock:{id:'loomy', version:'1.2'}}
      ]} : {network};
      return new Response(JSON.stringify({success:true,data}));
    });
    try {
      renderRouting('/routing?tab=plugins&model=not-found');
      expect(await screen.findByText('没有与此别名匹配的已审核模型。')).toBeTruthy();
      expect(screen.queryByText('upstream/123')).toBeNull();
      fireEvent.change(screen.getByLabelText('统一模型别名'),{target:{value:'shared-alias'}});
      expect(await screen.findByRole('heading',{name:'可参与路由 (1)'})).toBeTruthy();
      expect(screen.getByRole('heading',{name:'已排除 (2)'})).toBeTruthy();
      // 插件路由一览（只读）与草稿工作台各显示一次同一原文；断言只关心「有且为两条」。
      expect(screen.getAllByText('账号已撤销').length).toBe(2);
      expect(screen.getByText(/账号：workbuddy@1.2/)).toBeTruthy();
      expect(screen.getAllByRole('link', { name:'查看此账号的模型' }).map(link => link.getAttribute('href')))
        .toEqual(['/model-manage?tab=review&account=' + id, '/model-manage?tab=review&account=' + other]);
      expect(screen.getAllByRole('link', { name:'签到记录' }).map(link => link.getAttribute('href')))
        .toEqual(['/channels/checkins?tab=records&account=' + id, '/channels/checkins?tab=records&account=' + other]);
      fireEvent.click(screen.getByRole('button',{name:'编辑该渠道'}));
      fireEvent.change(screen.getByRole('combobox',{name:'选择账号'}),{target:{value:other}});
      fireEvent.click(screen.getByRole('button',{name:'添加账号'}));
      fireEvent.change(screen.getAllByLabelText('角色')[1],{target:{value:'backup'}});
      fireEvent.click(screen.getByRole('button',{name:'预演草稿影响'}));
      expect(await screen.findByText('可用备用')).toBeTruthy();
      expect(fetcher.mock.calls.filter(([,opts]) => opts?.method === 'PUT')).toHaveLength(0);
      fireEvent.click(screen.getByRole('button',{name:'返回修改'}));
      expect(screen.queryByRole('button',{name:'确认并保存草稿'})).toBeNull();
      fireEvent.change(screen.getByLabelText('渠道名称'),{target:{value:'changed'}});
      fireEvent.click(screen.getByRole('button',{name:'预演草稿影响'}));
      fireEvent.click(await screen.findByRole('button',{name:'确认并保存草稿'}));
      expect(await screen.findByText('路由渠道已保存。')).toBeTruthy();
      const saved=fetcher.mock.calls.find(([url]) => url === '/api/plugins/route-channels/channel-A');
      expect(saved?.[1]?.method).toBe('PUT');
      expect(JSON.parse(String(saved?.[1]?.body))).toMatchObject({ name:'changed',expected_revision:7,expected_route_version:11,expected_impact_token:'c'.repeat(64),accounts:[
        {account_id:id,role:'primary', priority:10},{account_id:other,role:'backup',weight:1}
      ]});
      expect(apiMock.getRoutingPolicy).not.toHaveBeenCalled();
    } finally { fetcher.mockRestore(); }
  });

  it('代理直达不加载路由档案或回放，键盘可以返回配置', async () => {
    renderRouting('/routing?tab=proxy&from=settings');
    expect(screen.getByRole('heading', { level: 1, name: '路由网络' })).toBeTruthy();
    const proxyTab = screen.getByRole('tab', { name: '网络代理' });
    expect(proxyTab.getAttribute('aria-selected')).toBe('true');
    expect(await screen.findByRole('heading', { name: '出口代理列表' })).toBeTruthy();
    expect(apiMock.getRoutingPolicy).not.toHaveBeenCalled();
    expect(apiMock.getRoutingFlow).not.toHaveBeenCalled();

    fireEvent.keyDown(proxyTab, { key: 'ArrowRight' });
    const configTab = screen.getByRole('tab', { name: '路由配置' });
    expect(configTab.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(configTab);
    await waitFor(() => expect(apiMock.getRoutingPolicy).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('heading', { name: '出口代理列表' })).toBeNull();
  });

  it('模式分段 + 配置 rail 五区 + 切 rail 不丢未保存草稿 + 预演只读', async () => {
    const { container } = renderRouting();
    await waitFor(() => expect(screen.getByText('分层档案')).toBeTruthy(), { timeout: 3000 });

    // 顶部模式分段：路由配置 / 请求回放
    expect(modeButton(container, '路由配置')).toBeTruthy();
    expect(modeButton(container, '请求回放')).toBeTruthy();

    // 配置 rail：全局默认 / 错误处理 + 特殊三项（压缩上下文 / 图片兼容 / 标题生成）
    // 注：动态的「模型路由 gpt-4o」「路由组 g1」条目不进这一断言（数量随数据变）
    const labels = Array.from(container.querySelectorAll('.rt-nav-label')).map((el) =>
      el.textContent?.trim(),
    );
    ['全局默认', '错误处理', '压缩上下文', '图片兼容', '标题生成'].forEach((want) =>
      expect(labels).toContain(want),
    );

    // 左栏头（对齐 A2A RoutingRail 的 SidebarHeader）：标题 + 条目总数 + 新增
    const railHead = container.querySelector('.rt-rail-head');
    expect(railHead).toBeTruthy();
    expect(railHead?.textContent).toContain('路由配置');
    // 3 个默认规则项（全局默认/错误处理/并发请求）+ 特殊三项 + 1 个模型档案 + 1 个路由组 = 8
    expect(railHead?.querySelector('.rt-count')?.textContent).toBe('8');
    expect(railHead?.querySelector('button')?.getAttribute('aria-label')).toBe('新增路由配置');

    // 路由组条目显示组名（不是组 id），id 留在 title 里供定位
    expect(labels).toContain('快速组');
    const groupItem = railButton(container, '快速组');
    expect(groupItem.getAttribute('title')).toBe('g1');

    // 页头策略摘要（对齐 A2A routing-page-policy）：策略 · 粘滞 模式
    expect(container.querySelector('.rt-pagebar-policy')?.textContent).toContain('加权随机');
    expect(container.querySelector('.rt-pagebar-policy')?.textContent).toContain('粘滞 自动');

    // 总开关提示（enabled=true 走「已启用」分支）
    expect(container.textContent).toContain('多规则已启用');
    // 层栏：全局 + 模型级 gpt-4o（rail 里模型条目；模型档案区还会出现同名
    // 副本 —— 用 getAllByText 防多命中）
    expect(screen.getAllByText('gpt-4o').length).toBeGreaterThanOrEqual(1);

    // 切到模型级层 → ProfileForm 渲染三态控件；改一笔草稿（清空）。
    // gpt-4o 会出现在多个位置（模型路由 rail 条目 + 模型档案区），取全部
    // 里的第一个可点击项。
    const modelEntries = screen.getAllByText('gpt-4o');
    expect(modelEntries.length).toBeGreaterThanOrEqual(1);
    fireEvent.click(modelEntries[0]);
    // 切到模型级层 → ProfileForm 渲染三态控件（「路由策略」会同时出现在基础策略卡
    // 与档案表单，故用 getAllByText 防多命中）
    await waitFor(() => expect(screen.getAllByText('路由策略').length).toBeGreaterThanOrEqual(1));
    expect(container.textContent).toContain('只覆盖此模型需要调整的规则，其余沿用全局默认。');
    expect(container.querySelectorAll('.rt-seg').length).toBeGreaterThanOrEqual(5);

    const clearBtns = Array.from(container.querySelectorAll('.rt-seg button')).filter(
      (b) => b.textContent === '清空',
    );
    expect(clearBtns.length).toBeGreaterThan(0);
    fireEvent.click(clearBtns[0]);
    await waitFor(() => expect(container.textContent).toContain('有未保存的修改'));

    // 切到「压缩上下文」再切回「全局默认」：草稿仍在（rail 切换不是重置）
    fireEvent.click(railButton(container, '压缩上下文'));
    await waitFor(() => expect(container.textContent).toContain('压缩上下文'));
    fireEvent.click(railButton(container, '全局默认'));
    await waitFor(() => expect(container.textContent).toContain('有未保存的修改'));

    fireEvent.click(modeButton(container, '请求回放'));
    await screen.findByLabelText('请求 ID');
    fireEvent.click(modeButton(container, '路由配置'));
    expect(container.textContent).toContain('有未保存的修改');

    expect(screen.getByRole('region', { name: '已保存配置的候选预演' })).toBeTruthy();
    expect(screen.getByText(/不包含草稿、不发送上游请求/)).toBeTruthy();
    expect(apiMock.getRoutingQueue).not.toHaveBeenCalled();
    const previewModel = screen.getByRole('textbox', { name: '输入模型名（请求名），如 gpt-4o' });
    apiMock.getRoutingQueue.mockResolvedValueOnce({ data: { strategy: 'ranked', ordered: [], appliedLayers: ['global'] } });
    fireEvent.change(previewModel, { target: { value: ' example-model ' } });
    fireEvent.keyDown(previewModel, { key: 'Enter' });
    await screen.findByText('没有可用候选');
    expect(apiMock.getRoutingQueue).toHaveBeenCalledWith('example-model');
    expect(apiMock.previewRouting).not.toHaveBeenCalled();
    expect(screen.queryByText('没有可用候选')).toBeTruthy();
    fireEvent.change(previewModel, { target: { value: 'other-model' } });
    expect(screen.queryByText('没有可用候选')).toBeNull();

  });

  it.each([
    ['not_declared', '没有渠道匹配该模型', 'model_not_declared', '渠道未声明该模型'],
    ['unavailable', '有匹配渠道，但目前均不可用', 'channel_cooldown', '渠道冷却中'],
    ['filtered_by_profile', '当前路由规则排除了所有可用渠道', 'provider_disabled', '提供商被当前规则排除'],
  ])('renders preview evidence reported by the server: %s', async (previewState, label, reasonCode, reason) => {
    renderRouting();
    await screen.findByText('分层档案');
    apiMock.getRoutingQueue.mockResolvedValueOnce({
      data: {
        strategy: 'weighted',
        previewState,
        ordered: [],
        blocked: [{ id: 'fixture', name: 'Test channel', provider: 'openai', state: 'closed', reasonCode }],
      },
    });
    const model = screen.getByRole('textbox', { name: '输入模型名（请求名），如 gpt-4o' });
    fireEvent.change(model, { target: { value: 'mock-model' } });
    fireEvent.keyDown(model, { key: 'Enter' });
    expect(await screen.findByText(label)).toBeTruthy();
    expect(screen.getByText(`Test channel — ${reason}`)).toBeTruthy();
  });

  it('保存中的后续编辑不会被响应覆盖，且只把已提交的快照标为已保存', async () => {
    let complete!: (value: unknown) => void;
    apiMock.saveRoutingProfiles.mockImplementationOnce(() => new Promise<unknown>((resolve) => { complete = resolve; }));
    const { container } = renderRouting();
    await screen.findByText('分层档案');
    fireEvent.click(railButton(container, 'gpt-4o'));
    const clears = () => within(container.querySelector('.rt-workspace-editor') as HTMLElement).getAllByRole('radio', { name: '清空' });
    fireEvent.click(clears()[0]);
    fireEvent.click(screen.getByRole('button', { name: '保存路由' }));
    await waitFor(() => expect(apiMock.saveRoutingProfiles).toHaveBeenCalledTimes(1));
    const submitted = apiMock.saveRoutingProfiles.mock.calls[0][0];
    fireEvent.click(clears()[1]);
    expect(apiMock.saveRoutingProfiles.mock.calls[0][1]).toBe('r1');
    await act(async () => complete({ success: true, data: { profiles: submitted, revision: 'r2', enabled: true } }));
    expect(apiMock.getRoutingPolicy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '保存路由' }).disabled).toBe(false);
    apiMock.saveRoutingProfiles.mockImplementationOnce(async (profiles: unknown) => ({
      success: true, data: { profiles, revision: 'r3', enabled: true },
    }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '保存路由' })));
    expect(apiMock.saveRoutingProfiles.mock.calls[1][0]).not.toEqual(submitted);
    expect(apiMock.saveRoutingProfiles.mock.calls[1][1]).toBe('r2');
  });

  it('旧服务没有版本信息时不能尝试保存', async () => {
    apiMock.getRoutingPolicy.mockResolvedValueOnce({ success: true, data: { ...POLICY.data, revision: undefined } });
    const { container } = renderRouting();
    await screen.findByText(/当前服务未提供版本校验/);
    fireEvent.click(railButton(container, 'gpt-4o'));
    const editor = within(container.querySelector('.rt-workspace-editor') as HTMLElement);
    fireEvent.click(editor.getAllByRole('radio', { name: '清空' })[0]);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '保存路由' }).disabled).toBe(true);
    expect(apiMock.saveRoutingProfiles).not.toHaveBeenCalled();
  });

  it('409 保留草稿，并阻止后续盲写；重读必须由用户确认', async () => {
    apiMock.saveRoutingProfiles.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }));
    const { container } = renderRouting();
    await screen.findByText('分层档案');
    fireEvent.click(railButton(container, 'gpt-4o'));
    const editor = within(container.querySelector('.rt-workspace-editor') as HTMLElement);
    const clear = editor.getAllByRole('radio', { name: '清空' })[0];
    fireEvent.click(clear);
    const save = screen.getByRole<HTMLButtonElement>('button', { name: '保存路由' });
    fireEvent.click(save);
    await screen.findByText(/本页草稿仍保留/);
    expect(clear.getAttribute('aria-checked')).toBe('true');
    expect(save.disabled).toBe(true);
    expect(apiMock.getRoutingPolicy).toHaveBeenCalledTimes(1);
    fireEvent.click(editor.getByRole('button', { name: '重新读取' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(apiMock.getRoutingPolicy).toHaveBeenCalledTimes(1);
    expect(clear.getAttribute('aria-checked')).toBe('true');
  });

  it('全局变更先列出影响，确认前不写入', async () => {
    const { container } = renderRouting();
    await screen.findByText('分层档案');
    const editor = within(container.querySelector('.rt-workspace-editor') as HTMLElement);
    fireEvent.click(editor.getAllByRole('radio', { name: '清空' })[1]);
    const review = editor.getByRole('button', { name: '检查后保存' });
    fireEvent.click(review);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/影响继承这些字段的模型/)).toBeTruthy();
    expect(apiMock.saveRoutingProfiles).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(apiMock.saveRoutingProfiles).not.toHaveBeenCalled();
    fireEvent.click(review);
    apiMock.saveRoutingProfiles.mockImplementationOnce(async (profiles: unknown) => ({
      success: true, data: { profiles, revision: 'r2', enabled: true },
    }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认保存档案' }));
    await waitFor(() => expect(apiMock.saveRoutingProfiles).toHaveBeenCalledOnce());
    expect(apiMock.saveRoutingProfiles.mock.calls[0][1]).toBe('r1');
  });

  it('恢复只提交展示过的上一版和当前版本；取消不写入', async () => {
    const previous = { ...POLICY.data.profiles, groups: [] };
    apiMock.getRoutingProfilesHistory.mockResolvedValue({
      success: true, data: { revision: 'r1', previous: { revision: 'r0', profiles: previous } },
    });
    apiMock.restoreRoutingProfiles.mockResolvedValue({
      success: true, data: { enabled: true, revision: 'r2', profiles: previous },
    });
    renderRouting();
    const review = await screen.findByRole('button', { name: '查看上一版档案' });
    fireEvent.click(review);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/依赖这些组的请求可能改变选路/)).toBeTruthy();
    expect(within(dialog).getByText(/只还原路由档案/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(apiMock.restoreRoutingProfiles).not.toHaveBeenCalled();
    fireEvent.click(review);
    const opened = await screen.findByRole('dialog');
    fireEvent.click(within(opened).getByRole('button', { name: '确认回滚档案' }));
    await waitFor(() => expect(apiMock.restoreRoutingProfiles).toHaveBeenCalledWith('r1', 'r0'));
  });

  it('按模型名或路由组 ID 筛选，收起再展开不清空筛选', async () => {
    const { container } = renderRouting();
    const search = await screen.findByRole('searchbox', { name: '搜索模型和路由组' });
    fireEvent.change(search, { target: { value: 'G1' } });
    expect(railButton(container, '快速组')).toBeTruthy();
    expect(container.querySelector('[data-route-scope="m:gpt-4o"]')).toBeNull();
    expect(railButton(container, '全局默认')).toBeTruthy();
    fireEvent.click(railButton(container, '快速组'));
    expect(railButton(container, '快速组').getAttribute('aria-current')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: '收起路由菜单' }));
    expect(screen.queryByRole('searchbox', { name: '搜索模型和路由组' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '展开路由菜单' }));
    expect((screen.getByRole('searchbox', { name: '搜索模型和路由组' }) as HTMLInputElement).value).toBe('G1');
    fireEvent.change(search, { target: { value: 'no-match' } });
    expect(screen.getByText('没有匹配的路由')).toBeTruthy();
    expect(railButton(container, '错误处理')).toBeTruthy();
  });

  it('手动刷新回放只刷新请求，不重读或覆盖路由档案草稿', async () => {
    const { container } = renderRouting();
    await screen.findByText('分层档案');
    fireEvent.click(railButton(container, 'gpt-4o'));
    const clear = Array.from(container.querySelectorAll('.rt-seg button')).find((b) => b.textContent === '清空');
    if (!clear) throw new Error('profile clear control missing');
    fireEvent.click(clear);
    await waitFor(() => expect(container.querySelector('.rt-mode-count')).toBeTruthy());

    fireEvent.click(modeButton(container, '请求回放'));
    await screen.findByText('暂无可回放的请求');
    const calls = requestFlowCalls().length;
    const policyCalls = apiMock.getRoutingPolicy.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: /^刷新$/ }));
    await waitFor(() => expect(requestFlowCalls().length).toBeGreaterThan(calls));
    expect(apiMock.getRoutingPolicy).toHaveBeenCalledTimes(policyCalls);

    fireEvent.click(modeButton(container, '路由配置'));
    expect(railButton(container, 'gpt-4o').getAttribute('aria-current')).toBe('true');
    expect(container.querySelector('.rt-mode-count')).toBeTruthy();
  });

  it('特殊路由只在首次打开时读取，切到回放再返回仍保留草稿', async () => {
    apiMock.getCompactRoutes.mockResolvedValue({
      success: true, data: { config: { enabled: false, rules: [] }, revision: 'r1' },
    });
    const { container } = renderRouting();
    await screen.findByText('分层档案');
    expect(apiMock.getCompactRoutes).not.toHaveBeenCalled();
    fireEvent.click(railButton(container, '压缩上下文'));
    const editor = await screen.findByRole('region', { name: '压缩上下文' });
    const toggle = within(editor).getByRole('switch');
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(modeButton(container, '请求回放'));
    expect(screen.queryByRole('region', { name: '压缩上下文' })).toBeNull();
    fireEvent.click(modeButton(container, '路由配置'));
    expect(within(screen.getByRole('region', { name: '压缩上下文' })).getByRole('switch').getAttribute('aria-checked')).toBe('true');
    expect(apiMock.getCompactRoutes).toHaveBeenCalledTimes(1);
    expect(apiMock.saveCompactRoutes).not.toHaveBeenCalled();
  });

  it('P1-9 总开关：有未保存档案草稿时只同步标量，不覆盖本地 profiles', async () => {
    // 服务端返回的快照与本地草稿不同（全局策略被改成 ranked）：
    // 旧实现无条件 applyPolicy → profiles/savedProfiles 都被替换，草稿与 dirty 消失。
    apiMock.saveRoutingEnabled.mockResolvedValue({
      success: true,
      data: {
        ...POLICY.data,
        enabled: false,
        profiles: {
          ...POLICY.data.profiles,
          global: { ...POLICY.data.profiles.global, strategy: 'ranked' },
        },
      },
    });
    const { container } = renderRouting();
    await waitFor(() => expect(screen.getByText('分层档案')).toBeTruthy(), { timeout: 3000 });

    // 制造未保存草稿：点进模型级层，清空一个三态字段
    const modelEntries = screen.getAllByText('gpt-4o');
    fireEvent.click(modelEntries[0]);
    await waitFor(() => expect(container.querySelectorAll('.rt-seg').length).toBeGreaterThanOrEqual(5));
    const clearBtns = Array.from(container.querySelectorAll('.rt-seg button')).filter(
      (b) => b.textContent === '清空',
    );
    expect(clearBtns.length).toBeGreaterThan(0);
    fireEvent.click(clearBtns[0]);
    await waitFor(() => expect(container.textContent).toContain('有未保存的修改'));

    // 拨总开关：响应里的 profiles 是服务端快照，不得覆盖本地草稿
    fireEvent.click(screen.getByRole('switch', { name: '多规则路由总开关' }));
    await waitFor(() => expect(apiMock.saveRoutingEnabled).toHaveBeenCalledWith(false, 'r1'));
    // 标量已同步（徽标走「未启用」分支）
    await waitFor(() => expect(container.textContent).toContain('未启用'));
    // 关键断言：本地草稿仍在（dirty 未消失）
    expect(container.textContent).toContain('有未保存的修改');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '保存路由' }).disabled).toBe(true);
  });

  it('回放模式：进入拉最近请求列表；空态提示 + 选中请求后不回退空态', async () => {
    apiMock.getRouteReplay.mockClear();
    const { container } = renderRouting();
    await waitFor(() => expect(screen.getByText('分层档案')).toBeTruthy(), { timeout: 3000 });

    // 切到回放模式
    fireEvent.click(modeButton(container, '请求回放'));
    await waitFor(() => expect(container.textContent).toContain('暂无可回放的请求'));
    // 左栏「最近请求」走 flow 端点（A2A 同端）：detail=requests
    expect(requestFlowCalls().length).toBeGreaterThan(0);

    // 右栏默认是按 ID 回放面板（输入框提示在）；空列表不渲染请求按钮
    expect(container.querySelectorAll('.rt-replay-item').length).toBe(0);
    // 回放明细端点未被拉（未选中任何请求）
    expect(apiMock.getRouteReplay).not.toHaveBeenCalled();
  });

  it('已筛选的回放按条件查询并每 3 秒静默轮询（A2A 同口径）', async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    try {
      apiMock.getRoutingFlow.mockResolvedValue(flowReply({ matched: 37 }));
      renderRouting('/routing?routingReplay=choose');
      await act(async () => {});
      expect(requestFlowCalls()).toHaveLength(1);
      fireEvent.change(screen.getByRole('textbox', { name: '搜索请求、模型或账号' }), { target: { value: 'abc' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(requestFlowCalls()).toHaveLength(2);
      expect(requestFlowCalls()[1][0]).toMatchObject({
        minutes: 60, scope: 'window', detail: 'requests', offset: 0, limit: 30, search: 'abc',
      });
      expect(screen.getByText('37')).toBeTruthy();
      // 筛选态同样 3 秒静默轮询
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
      expect(requestFlowCalls()).toHaveLength(3);
      // 页面隐藏时不轮询
      hidden.mockReturnValue(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
      expect(requestFlowCalls()).toHaveLength(3);
      hidden.mockReturnValue(false);
      fireEvent.click(screen.getByRole('button', { name: /^刷新$/ }));
      await act(async () => {});
      expect(requestFlowCalls()).toHaveLength(4);
    } finally {
      cleanup();
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it('回放列表在可见时轮询，慢响应不重叠且离开后不更新', async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      let resolveRequest: ((data: unknown) => void) | undefined;
      apiMock.getRoutingFlow.mockImplementation((q: { detail?: string }) =>
        q?.detail === 'requests'
          ? new Promise((done) => { resolveRequest = done; })
          : Promise.resolve(flowReply()));
      renderRouting('/routing?routingReplay=choose');
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      // 首拉在挂载即发（A2A 同口径），但隐藏页不更新
      expect(requestFlowCalls()).toHaveLength(1);
      await act(async () => {
        resolveRequest?.({ success: true, data: { available: true, entries: [{ id: 'hidden-result', model: 'gpt-4o', status: 200, ts: 1 }], matched: 999 } });
        await vi.advanceTimersByTimeAsync(9_000);
      });
      expect(screen.queryByText('999')).toBeNull();
      // 恢复可见：补拉一次，再按 3s 轮询
      hidden.mockReturnValue(false);
      apiMock.getRoutingFlow.mockResolvedValue(flowReply({ matched: 5 }));
      fireEvent(document, new Event('visibilitychange'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(requestFlowCalls()).toHaveLength(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
      expect(requestFlowCalls()).toHaveLength(3);
      expect(screen.getByText('5')).toBeTruthy();
    } finally {
      cleanup();
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it('回放刷新只刷新列表与所选请求，不重读配置覆盖草稿', async () => {
    apiMock.getRoutingFlow.mockResolvedValue(flowReply({
      entries: [{ id: 'req-20', model: 'gpt-4o', status: 200, ts: 1_700_000_000_000 }],
      matched: 1,
    }));
    apiMock.getRouteReplay.mockResolvedValue({ data: null });
    const { container } = renderRouting();
    await waitFor(() => expect(modeButton(container, '请求回放')).toBeTruthy());
    fireEvent.click(modeButton(container, '请求回放'));
    await waitFor(() => expect(apiMock.getRouteReplay).toHaveBeenCalledWith('req-20'));
    const before = apiMock.getRoutingPolicy.mock.calls.length;
    const calls = requestFlowCalls().length;
    fireEvent.click(screen.getByRole('button', { name: /^刷新$/ }));
    expect(apiMock.getRoutingPolicy).toHaveBeenCalledTimes(before);
    await waitFor(() => expect(requestFlowCalls().length).toBeGreaterThan(calls));
    expect(apiMock.getRouteReplay).toHaveBeenCalledTimes(2);
  });

  it('回放左栏：列结构 + 筛选项 + 服务端过滤参数 + 翻页（对齐 A2A RoutingRequestList）', async () => {
    apiMock.getRoutingFlow.mockImplementation((q: { detail?: string }) =>
      Promise.resolve(q?.detail === 'models'
        ? flowReply({ models: ['claude-3', 'gpt-4o'] })
        : flowReply({
          matched: 45,
          entries: [
            {
              id: 'req-aaa',
              requestId: 'chatcmpl-aaa',
              model: 'gpt-4o',
              status: 200,
              durationMs: 820,
              ts: 1_700_000_000_000,
              channelId: 'ch-1',
              channelName: '渠道一',
            },
            {
              id: 'req-bbb',
              requestId: 'chatcmpl-bbb',
              model: 'claude-3',
              status: 500,
              durationMs: 1200,
              ts: 1_700_000_600_000,
              channelId: 'ch-2',
              channelName: '渠道二',
            },
            {
              // status=0 = 在途/未定论（flow 行同口径）：落「未记录」而不是「失败」
              id: 'req-ccc',
              requestId: 'chatcmpl-ccc',
              model: 'claude-3',
              status: 0,
              durationMs: 0,
              ts: 1_700_000_900_000,
              channelId: 'ch-3',
              channelName: '渠道三',
            },
          ],
        })));
    const { container } = renderRouting();
    await waitFor(() => expect(screen.getByText('分层档案')).toBeTruthy(), { timeout: 3000 });

    fireEvent.click(modeButton(container, '请求回放'));
    await waitFor(() => expect(container.querySelectorAll('.rt-replay-item').length).toBe(3));

    /** 最近一次列表请求的参数 */
    const lastParams = (): Record<string, unknown> | undefined => {
      const calls = requestFlowCalls();
      return calls.length ? (calls[calls.length - 1][0] as Record<string, unknown>) : undefined;
    };

    // 头：匹配数来自服务端 matched（不是本页条数）
    expect(container.querySelector('.rt-replay-rail-title .rt-count')?.textContent).toBe('45');

    // 行结构：模型 + 状态点；副行 = 时间 · 渠道 · 请求 id
    const rows = container.querySelectorAll('.rt-replay-item');
    expect(rows[0].querySelector('.rt-replay-state.is-success')).toBeTruthy();
    expect(rows[1].querySelector('.rt-replay-state.is-failed')).toBeTruthy();
    expect(rows[2].querySelector('.rt-replay-state.is-unknown')).toBeTruthy();
    expect(rows[2].querySelector('.rt-replay-state.is-failed')).toBeNull();
    expect(rows[2].textContent).toContain('未记录');
    expect(rows[0].textContent).toContain('chatcmpl-aaa');
    expect(rows[0].textContent).toContain('渠道一');

    // 首次请求参数：flow / 默认 60 分钟窗口 / offset 0 / limit 30（A2A 每页 30 条）
    expect(requestFlowCalls()[0][0]).toMatchObject({
      minutes: 60, scope: 'window', detail: 'requests', offset: 0, limit: 30,
    });

    // 搜索 → 服务端 search，且 offset 归零
    const search = container.querySelector<HTMLInputElement>(
      'input[aria-label="搜索请求、模型或账号"]',
    );
    expect(search).toBeTruthy();
    fireEvent.change(search as HTMLInputElement, { target: { value: 'aaa' } });
    await waitFor(() => expect(lastParams()).toMatchObject({ search: 'aaa', offset: 0 }));

    // 请求模型下拉：候选取 `detail=models`（窗口内真实请求过的模型）
    const modelSelect = container.querySelector<HTMLSelectElement>('select[aria-label="请求模型"]');
    await waitFor(() => expect(Array.from(modelSelect?.options ?? []).map((o) => o.value)).toEqual([
      '',
      'claude-3',
      'gpt-4o',
    ]));
    fireEvent.change(modelSelect as HTMLSelectElement, { target: { value: 'gpt-4o' } });
    await waitFor(() => expect(lastParams()).toMatchObject({ model: 'gpt-4o', search: 'aaa' }));

    // 时间范围：只有 5/10/30/60 四档（flow 窗口）
    const windowSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="已完成请求时间范围"]',
    );
    expect(Array.from(windowSelect?.options ?? []).map((o) => o.value)).toEqual(['5', '10', '30', '60']);
    fireEvent.change(windowSelect as HTMLSelectElement, { target: { value: '5' } });
    await waitFor(() => expect(lastParams()).toMatchObject({ minutes: 5 }));

    // 仅在途 → scope=running
    fireEvent.click(screen.getByRole('checkbox', { name: '仅在途' }));
    await waitFor(() => expect(lastParams()).toMatchObject({ scope: 'running' }));

    // 翻页：matched=45 → 2 页；下一页 → offset 30
    expect(container.querySelector('.rt-replay-foot')?.textContent).toContain('1 / 2');
    const next = Array.from(container.querySelectorAll<HTMLElement>('.rt-replay-foot button')).find(
      (b) => b.textContent === '下一页',
    );
    expect(next).toBeTruthy();
    fireEvent.click(next as HTMLElement);
    await waitFor(() => expect(lastParams()).toMatchObject({ offset: 30 }));
  });

  it('有未保存修改时「重新读取」先确认（对齐 A2A reloadConfig，不静默丢草稿）', async () => {
    const { container } = renderRouting();
    await waitFor(() => expect(screen.getByText('分层档案')).toBeTruthy(), { timeout: 3000 });

    // 先制造一处草稿修改：切到模型级层（gpt-4o），清空一个三态字段
    const modelNav = railButton(container, 'gpt-4o');
    expect(modelNav).toBeTruthy();
    fireEvent.click(modelNav as HTMLElement);
    await waitFor(() => expect(screen.getAllByText('路由策略').length).toBeGreaterThanOrEqual(1));

    const clearBtns = Array.from(container.querySelectorAll('.rt-seg button')).filter(
      (b) => b.textContent === '清空',
    );
    expect(clearBtns.length).toBeGreaterThan(0);
    fireEvent.click(clearBtns[0]);
    await waitFor(() => expect(container.textContent).toContain('有未保存的修改'));

    // 点页头「重新读取」→ 先出确认，不直接重读
    const reload = Array.from(container.querySelectorAll<HTMLElement>('.rt-pagebar-actions button')).find(
      (b) => b.textContent?.includes('重新读取'),
    );
    expect(reload).toBeTruthy();
    apiMock.getRoutingPolicy.mockClear();
    fireEvent.click(reload as HTMLElement);
    await waitFor(() =>
      expect(container.textContent).toContain('重新读取会丢弃未保存的路由档案修改'),
    );
    // 未确认前不发新请求（草稿还在）
    expect(apiMock.getRoutingPolicy).not.toHaveBeenCalled();
    expect(container.textContent).toContain('有未保存的修改');
  });

  /**
   * 配置画布（对齐 A2A RoutingConfigShell / RoutingCanvasLayout）。
   *
   * 钉住四件事，缺一条这套结构就会退化成「看起来像画布」：
   * 1. 账号路由视图 = 点阵外壳 + 连线层 + 三句图例（文案与图标形态照 A2A）
   * 2. 连线的 data 判据真的落在 DOM 上（源卡 / 组节点 / 成员槽位 / 作用域条目）
   * 3. 没有在途数据时**不画流动**（不许静态线冒充实时线）
   * 4. 特殊请求路由走 plain：去点阵、不挂连线层、不显示图例
   */
  it('画布外壳：点阵 + 连线层 + 三句图例，右列账号组卡片落在 DOM 上', async () => {
    apiMock.listChannels.mockResolvedValue({
      success: true, page: 1, page_size: 0, total: 3,
      data: [
        { id: 'c1', name: '账号一', models: [], channel_type: 'openai_compatible', status: 'enabled' },
        { id: 'c2', name: '账号二', models: [], channel_type: 'openai_compatible', status: 'disabled' },
        { id: 'c3', name: '账号三', models: [], channel_type: 'anthropic', status: 'disabled' },
      ],
    });
    const { container } = renderRouting();
    await waitFor(() => expect(screen.getByText('分层档案')).toBeTruthy(), { timeout: 3000 });
    await waitFor(() => expect(container.querySelectorAll('[data-route-node]').length).toBe(1));
    expect(container.querySelector('[data-route-account="c2"]')).toBeNull();

    // 默认显示关系图（右列账号组常驻）：外壳非 plain + 连线层已挂
    const shell = container.querySelector('.routing-config-shell');
    expect(shell).toBeTruthy();
    expect(shell?.classList.contains('is-plain')).toBe(false);
    expect(container.querySelector('.routing-canvas')).toBeTruthy();
    expect(shell?.querySelector('.routing-canvas-edges')).toBeTruthy();
    // 「路由关系图」按钮可关掉画布（只留中列配置卡）
    fireEvent.click(screen.getByRole('button', { name: '路由关系图' }));
    expect(container.querySelector('.routing-canvas-edges')).toBeNull();
    expect(container.querySelectorAll('[data-route-node]').length).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: '路由关系图' }));
    expect(shell?.querySelector('.routing-canvas-edges')).toBeTruthy();
    // 账号组列重新挂载后重新读取渠道
    fireEvent.click(await screen.findByRole('checkbox', { name: '显示已停用供应渠道' }));
    await waitFor(() => expect(container.querySelectorAll('[data-route-node]').length).toBe(2));

    // ② 三句图例
    const legend = container.querySelector('.routing-canvas-legend');
    expect(legend).toBeTruthy();
    expect(legend?.textContent).toContain('实线：配置中参与，不代表实时命中');
    expect(legend?.textContent).toContain('对话请求在途');
    expect(legend?.textContent).toContain('连线只展示已配置或正在编辑的成员。');
    expect(legend?.querySelector('i')).toBeTruthy();

    // ③ 源卡 = 中列配置（连线起点），节点 = 右列账号组卡片（一个供应商一张）
    expect(container.querySelector('[data-route-source]')).toBeTruthy();
    const nodes = Array.from(container.querySelectorAll<HTMLElement>('[data-route-node]'));
    expect(nodes.map((n) => n.dataset.routeNode)).toEqual(['openai_compatible', 'anthropic']);
    // openai 组有启用账号 → 连通；anthropic 全禁用 → 不连通
    expect(nodes[0].hasAttribute('data-route-connected')).toBe(true);
    expect(nodes[1].hasAttribute('data-route-connected')).toBe(false);
    expect(
      Array.from(nodes[0].querySelectorAll<HTMLElement>('[data-route-account]')).map((a) => a.dataset.routeAccount),
    ).toEqual(['c1', 'c2']);
    expect(nodes[0].textContent).toContain('个账号启用');
    const scope = container.querySelector('[data-route-scope][data-active]');
    expect(scope?.getAttribute('data-route-scope')).toBe('global');

    // ④ 没有在途数据 → 一条流动线都不许有
    expect(container.querySelector('.routing-canvas-edges .is-running')).toBeNull();
  });

  it('账号组启停：开关走真实 PATCH /api/channels/:id，改后刷新列表', async () => {
    apiMock.listChannels.mockResolvedValue({
      success: true, page: 1, page_size: 0, total: 2,
      data: [
        { id: 'c1', name: '账号一', models: [], channel_type: 'openai_compatible', status: 'enabled' },
        { id: 'c2', name: '账号二', models: [], channel_type: 'openai_compatible', status: 'disabled' },
      ],
    });
    const { container } = renderRouting();
    fireEvent.click(await screen.findByRole('checkbox', { name: '显示已停用供应渠道' }));
    await waitFor(() => expect(container.querySelector('[data-route-account="c2"]')).toBeTruthy(), { timeout: 3000 });
    const row = container.querySelector<HTMLElement>('[data-route-account="c2"]') as HTMLElement;
    const sw = row.querySelector<HTMLElement>('[role="switch"]') as HTMLElement;
    expect(sw.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(sw);
    await waitFor(() => expect(apiMock.patchChannel).toHaveBeenCalledWith('c2', { status: 'enabled' }));
    await waitFor(() => expect(apiMock.listChannels.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('画布只统计实际登记的正式请求，不用同名模型推断组或成员命中', async () => {
    apiMock.listInflightRequests.mockResolvedValue({
      success: true,
      total: 2,
      data: [
        { id: 'inflight-1', model: 'gpt-4o', source: 'data_plane', started_at: 1, elapsed_ms: 1000, stream: true },
        { id: 'inflight-2', model: 'gpt-4o', source: 'admin_chat_test', started_at: 1, elapsed_ms: 500, stream: true },
      ],
    });
    const { container } = renderRouting();
    await waitFor(() => expect(screen.getByText('分层档案')).toBeTruthy(), { timeout: 3000 });
    fireEvent.click(railButton(container, 'gpt-4o'));
    await waitFor(() => expect(container.querySelector('.routing-canvas-traffic')?.getAttribute('data-inflight-count')).toBe('1'));
    // 在途只统计总数，不把请求归因到某张卡片或某行 → 没有任何 data-route-running
    expect(container.querySelector('[data-route-running]')).toBeNull();
    expect(container.querySelector('.routing-canvas-edges .is-running')).toBeNull();
  });

  it('特殊请求路由走 plain：去点阵、不挂连线层、不显示图例', async () => {
    const { container } = renderRouting();
    await waitFor(() => expect(screen.getByText('分层档案')).toBeTruthy(), { timeout: 3000 });

    fireEvent.click(railButton(container, '压缩上下文'));
    await waitFor(() =>
      expect(container.querySelector('.routing-config-shell')?.classList.contains('is-plain')).toBe(
        true,
      ),
    );
    expect(container.querySelector('.routing-canvas-edges')).toBeNull();
    expect(container.querySelector('.routing-canvas-legend')).toBeNull();
    expect(container.querySelector('.routing-canvas')).toBeNull();
  });

  it('回放筛选把真实值映射为 flow 查询参数，并在服务端过滤后保留已选模型', async () => {
    apiMock.getRoutingFlow.mockImplementation((q: { detail?: string }) =>
      Promise.resolve(q?.detail === 'models'
        ? flowReply({ models: ['claude-3', 'gpt-4o'] })
        : flowReply({
          matched: 2,
          entries: [
            { id: 'req-1', model: 'gpt-4o', status: 500, ts: 1_700_000_000_000 },
            { id: 'req-2', model: 'claude-3', status: 200, ts: 1_700_000_001_000 },
          ],
        })));
    const { container } = renderRouting();
    fireEvent.click(modeButton(container, '请求回放'));
    await waitFor(() => expect(requestFlowCalls().length).toBeGreaterThan(0));
    await waitFor(() => expect(
      Array.from((screen.getByLabelText('请求模型') as HTMLSelectElement).options)
        .map((option) => option.value),
    ).toEqual(expect.arrayContaining(['gpt-4o', 'claude-3'])));
    apiMock.getRoutingFlow.mockClear();

    fireEvent.change(screen.getByLabelText('请求模型'), { target: { value: 'gpt-4o' } });
    fireEvent.change(screen.getByLabelText('已完成请求时间范围'), { target: { value: '5' } });
    fireEvent.change(screen.getByRole('textbox', { name: '搜索请求、模型或账号' }), {
      target: { value: '  gpt  ' },
    });

    await waitFor(() => {
      expect(requestFlowCalls().some(([params]) =>
        params.model === 'gpt-4o' && params.search === 'gpt' && params.minutes === 5
          && params.scope === 'window' && params.detail === 'requests'
          && params.offset === 0 && params.limit === 30,
      )).toBe(true);
    }, { timeout: 1500 });
    // The active selection stays available even though filtered rows only contain it.
    expect(Array.from(screen.getByLabelText('请求模型').querySelectorAll('option')).map((o) => o.getAttribute('value')))
      .toContain('gpt-4o');
  });

  it('仅在途筛选走 flow scope=running，搜索与时间窗都下推服务端', async () => {
    apiMock.getRoutingFlow.mockImplementation((q: { detail?: string; scope?: string }) =>
      Promise.resolve(q?.detail === 'models'
        ? flowReply({ models: [] })
        : flowReply({
          matched: 2,
          entries: [
            { id: 'inflight-new', model: 'GPT-4o', channelName: 'FastChannel', status: 0, durationMs: 120, ts: Date.now() - 30_000 },
            { id: 'inflight-other', model: 'claude-3', channelName: 'OtherChannel', status: 0, durationMs: 80, ts: Date.now() - 20_000 },
          ],
        })));
    const { container } = renderRouting();
    fireEvent.click(modeButton(container, '请求回放'));
    await waitFor(() => expect(requestFlowCalls().length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('checkbox', { name: '仅在途' }));
    await waitFor(() => expect(requestFlowCalls().some(([q]) => q.scope === 'running')).toBe(true));
    await waitFor(() => expect(container.querySelectorAll('.rt-replay-item')).toHaveLength(2));
    // 在途行状态点 = running（「在途」），不是失败
    expect(container.querySelector('.rt-replay-item .rt-replay-state.is-running')).toBeTruthy();
    expect(container.querySelector('.rt-replay-item')?.textContent).toContain('FastChannel');

    fireEvent.change(screen.getByRole('textbox', { name: '搜索请求、模型或账号' }), {
      target: { value: 'gpt' },
    });
    await waitFor(() => expect(requestFlowCalls().some(([q]) =>
      q.scope === 'running' && q.search === 'gpt')).toBe(true), { timeout: 1500 });

    fireEvent.change(screen.getByLabelText('已完成请求时间范围'), { target: { value: '5' } });
    await waitFor(() => expect(requestFlowCalls().some(([q]) =>
      q.scope === 'running' && q.minutes === 5)).toBe(true));
  });

  it('仅在途列表按服务端 30 条分页（下一页 → offset 30），不一次渲染全部', async () => {
    apiMock.getRoutingFlow.mockImplementation((q: { detail?: string; offset?: number }) =>
      Promise.resolve(q?.detail === 'models'
        ? flowReply({ models: [] })
        : flowReply({
          matched: 31,
          entries: q.offset === 30
            ? [{ id: 'inflight-30', model: 'gpt-4o', status: 0, ts: 1 }]
            : Array.from({ length: 30 }, (_, index) => ({
              id: `inflight-${index}`,
              model: 'gpt-4o',
              status: 0,
              durationMs: index,
              ts: 1_700_000_000_000 - index * 1000,
            })),
        })));
    const { container } = renderRouting();
    fireEvent.click(modeButton(container, '请求回放'));
    await waitFor(() => expect(requestFlowCalls().length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('checkbox', { name: '仅在途' }));
    await waitFor(() => expect(container.querySelectorAll('.rt-replay-item')).toHaveLength(30));
    expect(container.querySelector('.rt-replay-foot')?.textContent).toContain('1 / 2');
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    await waitFor(() => expect(requestFlowCalls().some(([q]) => q.offset === 30 && q.scope === 'running')).toBe(true));
    await waitFor(() => expect(container.querySelectorAll('.rt-replay-item')).toHaveLength(1));
    expect(container.querySelector('.rt-replay-item')?.textContent).toContain('inflight-30');
  });

  it('当前生效配置只读已保存快照，主备候选链与 rail 分组标签可见', async () => {
    const { container } = renderRouting();
    await waitFor(() => expect(screen.getByText('分层档案')).toBeTruthy(), { timeout: 3000 });

    // rail 分组标签：默认规则 / 模型路由 / 自定义路由组（不再只有散落的条目）
    const railTitles = Array.from(container.querySelectorAll('.rt-rail-group-title')).map((el) => el.textContent);
    expect(railTitles.some((text) => text?.includes('默认规则'))).toBe(true);
    expect(railTitles.some((text) => text?.includes('模型路由') && text?.includes('1'))).toBe(true);
    expect(railTitles.some((text) => text?.includes('自定义路由组') && text?.includes('1'))).toBe(true);

    // 全局默认作用域的默认生效快照（enabled=true）
    const summary = screen.getByRole('region', { name: '当前生效配置' });
    expect(summary.textContent).toContain('已保存并生效');
    expect(summary.textContent).toContain('多规则已启用');
    expect(summary.textContent).toContain('版本 {{revision}}');
    expect(summary.textContent).not.toContain('草稿未保存');
    const grid = summary.querySelector('.rt-active-grid')?.textContent ?? '';
    expect(grid).toContain('全局默认');
    expect(grid).toContain('加权随机');
    expect(grid).toContain('自动');
    expect(grid).toContain('会话粘滞 > 消耗顺序');
    expect(summary.textContent).toContain('当前作用域没有引用路由组；请求按候选渠道顺序选路。');

    // 移动端快速切换作用域的选项覆盖模型 / 路由组 / 高级规则
    const quick = screen.getByRole('combobox', { name: '快速切换路由作用域' }) as HTMLSelectElement;
    expect(quick.value).toBe('global');
    const optionValues = Array.from(quick.options).map((option) => option.value);
    expect(optionValues).toEqual(expect.arrayContaining(['global', 'm:gpt-4o', 'g:g1', 'errors']));
  });

  it('快速切换作用域后展示已保存策略与主备候选链，草稿只标记不改写生效值', async () => {
    const { container } = renderRouting();
    await waitFor(() => expect(screen.getByText('分层档案')).toBeTruthy(), { timeout: 3000 });
    const quick = screen.getByRole('combobox', { name: '快速切换路由作用域' }) as HTMLSelectElement;

    // 模型级：已保存 strategy=ranked，默认组 g1 → 主备候选链来自已保存组
    fireEvent.change(quick, { target: { value: 'm:gpt-4o' } });
    let summary = screen.getByRole('region', { name: '当前生效配置' });
    expect(summary.querySelector('.rt-active-grid')?.textContent).toContain('gpt-4o');
    expect(summary.querySelector('.rt-active-grid')?.textContent).toContain('多因子调度');
    expect(summary.querySelector('.rt-active-grid')?.textContent).toContain('模型覆盖字段');
    expect(summary.querySelector('.rt-active-grid')?.textContent).toContain('{{n}} 项');
    expect(summary.textContent).toContain('路由组 {{name}}');
    const chain = summary.querySelector('.rt-candidate-chain');
    expect(chain?.getAttribute('aria-label')).toBe('主备候选顺序');
    expect(chain?.textContent).toContain('首选');
    expect(chain?.textContent).toContain('openai');
    expect(chain?.textContent).toContain('gpt-4o-2024-08-06');
    expect(chain?.querySelector('.rt-candidate-node.is-primary')).toBeTruthy();

    // 编辑草稿（清空某字段）：摘要提示草稿未保存，但生效策略仍是已保存的 ranked
    const clearBtns = Array.from(container.querySelectorAll('.rt-workspace-editor .rt-seg button')).filter(
      (b) => b.textContent === '清空',
    );
    expect(clearBtns.length).toBeGreaterThan(0);
    fireEvent.click(clearBtns[0]);
    await waitFor(() => expect(summary.textContent).toContain('草稿未保存'));
    expect(summary.textContent).toContain('当前生效的仍是已保存配置，保存后下一请求生效。');
    expect(summary.querySelector('.rt-active-grid')?.textContent).toContain('多因子调度');

    // 路由组作用域：组内覆盖取已保存组的三态值（组内轮询 / 会话内）
    fireEvent.change(quick, { target: { value: 'g:g1' } });
    summary = screen.getByRole('region', { name: '当前生效配置' });
    const grid = summary.querySelector('.rt-active-grid')?.textContent ?? '';
    expect(grid).toContain('快速组');
    expect(grid).toContain('组内覆盖');
    expect(grid).toContain('组内轮询');
    expect(grid).toContain('会话内');
    expect(summary.textContent).toContain('路由组 {{name}}');
    expect(summary.querySelector('.rt-candidate-chain')?.textContent).toContain('openai');

    // 切到高级规则（错误处理）时不再展示配置画布的「当前生效配置」摘要
    fireEvent.change(quick, { target: { value: 'errors' } });
    await waitFor(() => expect(screen.queryByRole('region', { name: '当前生效配置' })).toBeNull());
    expect(quick.value).toBe('errors');
  });

  it('只把匹配模型和指定组的返回快照显示为预演证据', async () => {
    renderRouting();
    await screen.findByText('分层档案');
    fireEvent.click(screen.getByText('高级预演'));
    const model = screen.getByLabelText('模型名（请求名）');
    const group = screen.getByLabelText('指定组 id（可选）');
    fireEvent.change(model, { target: { value: 'alias' } });
    fireEvent.change(group, { target: { value: 'plus' } });
    apiMock.previewRouting.mockResolvedValueOnce({ data: { model: 'alias', groupId: 'plus' } });
    fireEvent.click(within(model.closest('details')!).getByRole('button', { name: /^预演$/ }));
    const badge = await screen.findByText(/预演指定组：/);
    expect(badge).toBeTruthy();
    fireEvent.change(group, { target: { value: 'pro' } });
    expect(screen.queryByText(/预演指定组：/)).toBeNull();
    fireEvent.change(group, { target: { value: 'plus' } });
    expect(screen.getByText(/预演指定组：/)).toBeTruthy();
    fireEvent.change(model, { target: { value: 'another' } });
    expect(screen.queryByText(/预演指定组：/)).toBeNull();
  });

  it('候选预演卡片标出首选 / 备选 n 与顺位', async () => {
    renderRouting();
    await waitFor(() => expect(screen.getByText('分层档案')).toBeTruthy(), { timeout: 3000 });
    apiMock.getRoutingQueue.mockResolvedValueOnce({
      success: true,
      data: {
        strategy: 'ranked',
        sticky: 'auto',
        model: 'gpt-4o',
        pickedId: 'c1',
        ordered: [
          { id: 'c1', name: '渠道一', provider: 'openai', state: 'closed' },
          { id: 'c2', name: '渠道二', provider: 'zai', state: 'closed' },
        ],
        blocked: [],
        profilesEnabled: true,
        appliedLayers: ['global'],
        skipped: { provider_not_allowed: 0, provider_disabled: 0 },
      },
    });
    const preview = screen.getByRole('region', { name: '已保存配置的候选预演' });
    const input = within(preview).getByRole('textbox', { name: '输入模型名（请求名），如 gpt-4o' });
    fireEvent.change(input, { target: { value: 'gpt-4o' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(preview.querySelectorAll('.rt-candidate')).toHaveLength(2));
    const cards = Array.from(preview.querySelectorAll('.rt-candidate'));
    expect(cards[0].classList.contains('is-primary')).toBe(true);
    expect(cards[0].textContent).toContain('首选');
    expect(cards[0].textContent).toContain('渠道一');
    expect(cards[0].querySelector('.rt-candidate-rank')?.textContent).toBe('1');
    expect(cards[1].classList.contains('is-primary')).toBe(false);
    expect(cards[1].textContent).toContain('备选 {{n}}');
    expect(cards[1].textContent).toContain('渠道二');
    expect(cards[1].querySelector('.rt-candidate-rank')?.textContent).toBe('2');
  });

  it('并发请求面板接入移动端作用域、策略摘要与回放空态重置/隐藏分页', async () => {
    const { container } = renderRouting();
    await waitFor(() => expect(screen.getByText('分层档案')).toBeTruthy(), { timeout: 3000 });
    fireEvent.click(railButton(container, '并发请求'));
    expect(container.querySelector('.rt-mobile-scope')?.textContent).toBe('并发请求');
    expect(container.querySelector('.rt-pagebar-policy')?.textContent).toContain('并发请求');

    fireEvent.click(modeButton(container, '请求回放'));
    await screen.findByText('暂无可回放的请求');
    expect(container.querySelector('.rt-replay-foot')).toBeNull();
    const search = screen.getByRole('textbox', { name: '搜索请求、模型或账号' }) as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'no-hit' } });
    const resetBtn = await screen.findByRole('button', { name: '重置筛选' });
    fireEvent.click(resetBtn);
    await waitFor(() => expect(search.value).toBe(''));
  });
});
