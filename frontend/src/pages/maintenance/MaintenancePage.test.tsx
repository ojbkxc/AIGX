import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MaintenancePage from './MaintenancePage';
import type { MaintenanceDetailView, MaintenanceOverviewView } from '../../types/a2a';
import MaintenanceDetailDialog from './MaintenanceDetailDialog';
import { maintenanceMessage } from './format';

const mocks = vi.hoisted(() => ({
  getMaintenanceOverview: vi.fn(),
  getMaintenanceRecord: vi.fn(),
  runMaintenance: vi.fn(),
  retryMaintenance: vi.fn(),
  patchScheduledTask: vi.fn(),
  toast: vi.fn(),
}));
vi.mock('../../api', () => ({ api: mocks }));
vi.mock('../../components/Toast', () => ({ useToast: () => mocks.toast }));

const t = (key: string, opts?: Record<string, string | number>): string =>
  opts ? Object.entries(opts).reduce((acc, [k, v]) => acc.replace(`{{${k}}}`, String(v)), key) : key;

const overview = (): MaintenanceOverviewView => ({
  tasks: [
    { id: 'modelRefresh', enabled: true, interval: 60, min: 1, max: 1440, running: false, nextRunAt: Date.now() + 60000 },
    { id: 'updateCheck', enabled: true, interval: 20, min: 1, max: 1440, running: false },
    { id: 'pluginCatalogCheck', enabled: true, interval: 360, min: 1, max: 1440, running: false, checkMode: 'custom', autoUpdate: false },
    { id: 'magpiePluginCheck', enabled: true, interval: 360, min: 1, max: 1440, running: false },
    { id: 'installedScriptCheck', enabled: true, interval: 360, min: 1, max: 1440, running: false },
  ],
  latest: {},
  records: {
    items: [{
      id: 'run-1', taskId: 'modelRefresh', source: 'manual', startedAt: 1_700_000_000_000,
      status: 'completed', refreshed: 2, skipped: 0, failed: 0, total: 2, durationMs: 1200,
    }],
    total: 1, offset: 0, limit: 10,
  },
  retentionDays: 30,
  maxRecords: 2000,
});

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom 不实现 matchMedia：页面用它在窄屏退化为卡片列表。
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  mocks.getMaintenanceOverview.mockResolvedValue({ success: true, data: overview() });
  mocks.getMaintenanceRecord.mockResolvedValue({ success: true, data: { ...overview().records.items[0], results: [] } });
});
afterEach(() => cleanup());

describe('MaintenancePage（A2A 自动维护 1:1 面板）', () => {
  it('不展示其他记录的明细，也不允许据此重试', async () => {
    mocks.getMaintenanceRecord.mockResolvedValueOnce({ success: true, data: {
      ...overview().records.items[0], id: 'another-run', status: 'failed', failed: 1, results: [],
    } });
    render(<MaintenancePage t={t} />);
    fireEvent.click(await screen.findByRole('button', { name: '查看明细' }));
    expect(await screen.findByText('操作结果未确认，请刷新后核对。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '仅重试失败项' })).toBeNull();
  });

  it('任务不匹配时不播报成功、不打开错误明细', async () => {
    const onMutated = vi.fn();
    mocks.runMaintenance.mockResolvedValueOnce({ success: true, data: {
      ...overview().records.items[0], taskId: 'pluginCatalogCheck', results: [],
    } });
    render(<MaintenancePage t={t} onMutated={onMutated} />);
    fireEvent.click((await screen.findAllByRole('button', { name: '立即更新' }))[0]);
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('操作结果未确认，请刷新后核对。', 'error'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onMutated).not.toHaveBeenCalled();
  });

  it('渲染维护项目清单（五类任务，三类插件检查分开）与执行记录表', async () => {
    render(<MaintenancePage t={t} />);
    // 左栏「维护项目」清单里五类任务名各出现（默认显示名：任务名 + 记录表里的任务名）
    expect((await screen.findAllByText('模型目录更新')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('软件检查更新').length).toBeGreaterThan(0);
    expect(screen.getAllByText('原生目录检查').length).toBeGreaterThan(0);
    expect(screen.getAllByText('喜鹊清单刷新').length).toBeGreaterThan(0);
    expect(screen.getAllByText('已安装脚本更新检查').length).toBeGreaterThan(0);
    // 右栏执行记录表头
    expect(screen.getByText('执行记录')).toBeTruthy();
    expect(screen.getByText('共 1 次执行')).toBeTruthy();
    // 概览请求带默认分页；第二参是 AbortSignal，不参与断言（只校验首参）。
    await waitFor(() => expect(mocks.getMaintenanceOverview.mock.calls[0]?.[0])
      .toEqual(expect.objectContaining({ offset: 0, limit: 10 })));
  });

  it('点任务即时执行的按钮调用 runMaintenance 并打开明细', async () => {
    mocks.runMaintenance.mockResolvedValue({
      success: true,
      data: { ...overview().records.items[0], id: 'run-new', status: 'running', results: [] },
    });
    render(<MaintenancePage t={t} />);
    await screen.findAllByText('模型目录更新');
    const runButtons = screen.getAllByRole('button', { name: '立即更新' });
    fireEvent.click(runButtons[0]);
    await waitFor(() => expect(mocks.runMaintenance).toHaveBeenCalledWith('modelRefresh'));
    // 新一轮明细弹窗随即打开（用执行返回的详情缓存，不额外发请求）
    expect(await screen.findByText('重试生成新记录，不覆盖本次结果')).toBeTruthy();
  });

  it('明细仍在运行且与列表不同步时，等待下一次概览刷新再查询', async () => {
    const running = { ...overview().records.items[0], status: 'running', results: [] };
    mocks.getMaintenanceRecord.mockResolvedValueOnce({ success: true, data: { ...running } })
      .mockResolvedValueOnce({ success: true, data: { ...running } });
    render(<MaintenancePage t={t} />);
    fireEvent.click(await screen.findByRole('button', { name: '查看明细' }));
    await screen.findByText('重试生成新记录，不覆盖本次结果');
    expect(mocks.getMaintenanceRecord).toHaveBeenCalledTimes(2);
    mocks.getMaintenanceOverview.mockResolvedValueOnce({ data: overview() });
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(mocks.getMaintenanceRecord).toHaveBeenCalledTimes(3));
  });

  it('维护设置弹窗可打开并展示五类任务', async () => {
    render(<MaintenancePage t={t} />);
    await screen.findAllByText('模型目录更新');
    fireEvent.click(screen.getByRole('button', { name: '维护设置' }));
    expect(screen.getByText('自动维护与手动执行共用同一份结果记录')).toBeTruthy();
    expect(screen.getAllByText('执行间隔（分钟）').length).toBeGreaterThan(0);
    // 原生目录检查的跟随开关存在
    expect(screen.getByText('跟随「软件检查更新」计划')).toBeTruthy();
  });

  it('全部跳过（失败数为 0）也不发成功提示', async () => {
    mocks.runMaintenance.mockResolvedValue({
      success: true,
      data: { ...overview().records.items[0], id: 'run-skip', taskId: 'updateCheck', status: 'skipped', refreshed: 0, skipped: 1, total: 1, results: [] },
    });
    render(<MaintenancePage t={t} />);
    await screen.findAllByText('模型目录更新');
    fireEvent.click(screen.getAllByRole('button', { name: '立即检查' })[0]);
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('维护已结束，本次全部跳过', 'warning'));
    expect(mocks.toast).not.toHaveBeenCalledWith('维护已完成，结果已保存', 'success');
  });

  it('刷新失败时保留上次数据并标明是历史数据', async () => {
    render(<MaintenancePage t={t} />);
    await screen.findAllByText('模型目录更新');
    mocks.getMaintenanceOverview.mockRejectedValueOnce(new Error('network down'));
    fireEvent.click(screen.getByRole('button', { name: '刷新记录' }));
    expect(await screen.findByText(/无法刷新维护记录，显示的是/)).toBeTruthy();
    // 上次成功读取的清单仍在，不被清空
    expect(screen.getAllByText('模型目录更新').length).toBeGreaterThan(0);
  });

  it('表格使用 scoped mt-col-* 列宽类而不是冲突的 Tailwind w-* 类', async () => {
    const { container } = render(<MaintenancePage t={t} />);
    await screen.findByText('执行记录');
    const cols = [...container.querySelectorAll('#maintenance-history-table colgroup col')];
    expect(cols.map((c) => c.className)).toEqual([
      'mt-col-time',
      'mt-col-task',
      'mt-col-trigger',
      'mt-col-status',
      'mt-col-summary',
      'mt-col-duration',
      'mt-col-action',
    ]);
  });

  it('维护项目内按钮按键不触发整行选中，点击筛选后可点重置筛选', async () => {
    render(<MaintenancePage t={t} />);
    await screen.findAllByText('模型目录更新');
    mocks.getMaintenanceOverview.mockClear();

    const runBtn = screen.getAllByRole('button', { name: '立即更新' })[0];
    fireEvent.keyDown(runBtn, { key: 'Enter' });
    fireEvent.keyDown(runBtn, { key: ' ' });
    expect(mocks.getMaintenanceOverview).not.toHaveBeenCalled();

    const row = runBtn.closest('[role="button"]')!;
    fireEvent.keyDown(row, { key: 'Enter' });
    await waitFor(() =>
      expect(mocks.getMaintenanceOverview.mock.calls.some(
        ([params]) => (params as { taskId?: string } | undefined)?.taskId === 'modelRefresh',
      )).toBe(true),
    );

    const resetBtns = await screen.findAllByRole('button', { name: '重置筛选' });
    fireEvent.click(resetBtns[0]);
    // 重置后重新拉概览：组件传的筛选项全部回落成 undefined（接口层会过滤掉）。
    await waitFor(() => {
      const calls = mocks.getMaintenanceOverview.mock.calls;
      const last = calls.length ? calls[calls.length - 1]?.[0] : undefined;
      expect(last).toBeTypeOf('object');
      const params = last as Record<string, unknown>;
      expect(params).toMatchObject({ taskId: undefined, source: undefined, status: undefined, keyword: undefined });
    });
  });

  it('onRetry 在列表无对应 runId 时回退到 details 缓存的 taskId', async () => {
    const onMutated = vi.fn();
    mocks.runMaintenance.mockResolvedValueOnce({
      success: true,
      data: {
        ...overview().records.items[0],
        id: 'run-not-in-list',
        taskId: 'modelRefresh',
        status: 'partial',
        failed: 1,
        results: [{ id: 'item-1', provider: 'p1', status: 'failed', message: 'boom' }],
      },
    });
    mocks.retryMaintenance.mockResolvedValueOnce({
      success: true,
      data: {
        ...overview().records.items[0],
        id: 'run-retried',
        retryOf: 'run-not-in-list',
        taskId: 'modelRefresh',
        status: 'completed',
        failed: 0,
        results: [],
      },
    });

    render(<MaintenancePage t={t} onMutated={onMutated} />);
    await screen.findAllByText('模型目录更新');
    fireEvent.click(screen.getAllByRole('button', { name: '立即更新' })[0]);
    const retryBtn = await screen.findByRole('button', { name: '仅重试失败项' });
    expect(retryBtn.closest('.ui-modal-footer')).toBeTruthy();
    fireEvent.click(retryBtn);
    await waitFor(() => expect(mocks.retryMaintenance).toHaveBeenCalledWith('run-not-in-list', undefined));
    expect(onMutated).toHaveBeenCalled();
  });

  it('明细弹窗支持 roving tabIndex 与方向键切换，并在 compact 模式下渲染卡片', async () => {
    window.matchMedia = ((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    mocks.getMaintenanceRecord.mockResolvedValueOnce({
      success: true,
      data: {
        ...overview().records.items[0],
        status: 'partial',
        failed: 1,
        refreshed: 1,
        results: [
          { id: 'item-1', provider: 'openai', providerLabel: 'OpenAI', status: 'failed', message: 'timeout' },
          { id: 'item-2', provider: 'anthropic', providerLabel: 'Anthropic', status: 'refreshed' },
        ],
      },
    });

    render(<MaintenancePage t={t} />);
    await screen.findAllByText('模型目录更新');
    fireEvent.click(screen.getByRole('button', { name: '查看明细' }));
    await screen.findAllByText('OpenAI');
    // compact 渲染卡片而非 table
    const cards = document.querySelector('.mm-detail-cards');
    expect(cards).toBeTruthy();
    expect(cards!.textContent).toContain('OpenAI');
    expect(document.querySelector('.mm-detail-table')).toBeNull();

    const tabs = screen.getAllByRole('tab');
    const failedTab = tabs.find((el) => el.getAttribute('aria-selected') === 'true')!;
    expect(failedTab.textContent).toContain('失败');
    expect(failedTab.tabIndex).toBe(0);
    expect(tabs.filter((el) => el !== failedTab).every((el) => el.tabIndex === -1)).toBe(true);

    fireEvent.keyDown(failedTab, { key: 'ArrowRight' });
    await waitFor(() => {
      const active = screen.getAllByRole('tab').find((el) => el.getAttribute('aria-selected') === 'true')!;
      expect(active.textContent).toContain('成功');
      expect(active.tabIndex).toBe(0);
    });
  });

  it('维护设置跳过已停用任务的间隔校验并把按钮放在 Modal footer 中', async () => {
    const onMutated = vi.fn();
    mocks.patchScheduledTask.mockResolvedValue({ success: true });
    const data = overview();
    const second = data.tasks[1];
    if (!second) throw new Error('expected second maintenance task');
    data.tasks[1] = { ...second, enabled: false, interval: 0 };
    mocks.getMaintenanceOverview.mockResolvedValue({ success: true, data });

    render(<MaintenancePage t={t} onMutated={onMutated} />);
    await screen.findAllByText('模型目录更新');
    fireEvent.click(screen.getByRole('button', { name: '维护设置' }));
    const saveBtn = screen.getByRole('button', { name: '保存设置' });
    expect(saveBtn.closest('.ui-modal-footer')).toBeTruthy();
    fireEvent.click(saveBtn);
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('维护设置已保存', 'success'));
    expect(onMutated).toHaveBeenCalled();
  });

  it('window.matchMedia 缺失时不崩溃', async () => {
    const orig = window.matchMedia;
    // @ts-expect-error simulating environment without matchMedia
    window.matchMedia = undefined;
    try {
      render(<MaintenancePage t={t} />);
      expect(await screen.findByText('执行记录')).toBeTruthy();
    } finally {
      window.matchMedia = orig;
    }
  });

  it('renders credential maintenance card and detail expiry columns', async () => {
    const data = overview();
    data.tasks = [
      { id: 'credentialMaintenance', enabled: true, interval: 10, min: 1, max: 1440, running: false, nextRunAt: Date.now() + 60000 },
      ...data.tasks,
    ];
    mocks.getMaintenanceOverview.mockResolvedValue({ success: true, data });
    render(<MaintenancePage t={t} />);
    expect((await screen.findAllByText('凭证维护')).length).toBeGreaterThan(0);

    const detail: MaintenanceDetailView = {
      id: 'cred-run-1', taskId: 'credentialMaintenance', source: 'manual', startedAt: 1_700_000_000_000,
      status: 'completed', refreshed: 1, skipped: 0, failed: 0, total: 1, durationMs: 500,
      results: [{
        id: '0', provider: 'demo', providerLabel: 'Demo', accountId: 'acc-ok', accountName: '账号A',
        status: 'refreshed', expiresBefore: 1_700_000_000_000, expiresAfter: 1_700_003_600_000,
      }],
    };
    render(
      <MaintenanceDetailDialog
        t={t} detail={detail} loading={false} error="" busy={false}
        onReload={() => undefined} onClose={() => undefined} onRetry={() => undefined}
      />,
    );
    expect(screen.getByText('凭证变化')).toBeTruthy();
    expect(screen.getByText('有效期已延长')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '查看详情' }));
    expect(screen.getByText('刷新前有效期')).toBeTruthy();
    expect(screen.getByText('刷新后有效期')).toBeTruthy();
  });

  it('hides single-item retry for invalid credential failures and offers account link', () => {
    const detail: MaintenanceDetailView = {
      id: 'cred-run-2', taskId: 'credentialMaintenance', source: 'manual', startedAt: 1_700_000_000_000,
      status: 'failed', refreshed: 0, skipped: 0, failed: 1, total: 1, durationMs: 200,
      results: [{
        id: '0', provider: 'demo', providerLabel: 'Demo', accountId: 'acc-bad', accountName: '账号B',
        status: 'failed', message: '登录授权已失效', invalid: true,
      }],
    };
    const onAccount = vi.fn();
    render(
      <MaintenanceDetailDialog
        t={t} detail={detail} loading={false} error="" busy={false}
        onReload={() => undefined} onClose={() => undefined} onRetry={() => undefined} onAccount={onAccount}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '查看原因' }));
    expect(screen.getAllByText('登录授权已失效').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: '仅重试这一项' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '去账号页处理' }));
    expect(onAccount).toHaveBeenCalledWith('acc-bad');
  });

  it('maintenanceMessage localizes refresh-unconfirmed prefix and keeps error code suffix', () => {
    const msg = '上次续期结果未确认，不会重放一次性刷新令牌；请到账号页重新登录（错误码：refresh_outcome_uncertain）';
    const localized = maintenanceMessage((key) => `EN:${key}`, msg);
    expect(localized.startsWith('EN:上次续期结果未确认')).toBe(true);
    expect(localized.endsWith('（错误码：refresh_outcome_uncertain）')).toBe(true);
  });
});
