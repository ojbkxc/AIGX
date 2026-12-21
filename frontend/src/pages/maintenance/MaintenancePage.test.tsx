import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MaintenancePage from './MaintenancePage';
import type { MaintenanceOverviewView } from '../../types/a2a';

const mocks = vi.hoisted(() => ({
  getMaintenanceOverview: vi.fn(),
  getMaintenanceRecord: vi.fn(),
  runMaintenance: vi.fn(),
  retryMaintenance: vi.fn(),
}));
vi.mock('../../api', () => ({ api: mocks }));
vi.mock('../../components/Toast', () => ({ useToast: () => () => undefined }));

const t = (key: string, opts?: Record<string, string | number>): string =>
  opts ? Object.entries(opts).reduce((acc, [k, v]) => acc.replace(`{{${k}}}`, String(v)), key) : key;

const overview = (): MaintenanceOverviewView => ({
  tasks: [
    { id: 'modelRefresh', enabled: true, interval: 60, min: 1, max: 1440, running: false, nextRunAt: Date.now() + 60000 },
    { id: 'updateCheck', enabled: true, interval: 20, min: 1, max: 1440, running: false },
    { id: 'pluginCatalogCheck', enabled: true, interval: 360, min: 1, max: 1440, running: false, checkMode: 'custom', autoUpdate: false },
    { id: 'magpiePluginCheck', enabled: true, interval: 360, min: 1, max: 1440, running: false },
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
  it('渲染维护项目清单（四类任务）与执行记录表', async () => {
    render(<MaintenancePage t={t} />);
    // 左栏「维护项目」清单里四项任务名各出现（默认显示名：任务名 + 记录表里的任务名）
    expect((await screen.findAllByText('模型目录更新')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('软件检查更新').length).toBeGreaterThan(0);
    expect(screen.getAllByText('插件目录检查').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Magpie 插件检查').length).toBeGreaterThan(0);
    // 右栏执行记录表头
    expect(screen.getByText('执行记录')).toBeTruthy();
    expect(screen.getByText('共 1 次执行')).toBeTruthy();
    // 概览请求带默认分页
    await waitFor(() => expect(mocks.getMaintenanceOverview).toHaveBeenCalledWith(expect.objectContaining({ offset: 0, limit: 10 })));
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

  it('维护设置弹窗可打开并展示四项任务', async () => {
    render(<MaintenancePage t={t} />);
    await screen.findAllByText('模型目录更新');
    fireEvent.click(screen.getByRole('button', { name: '维护设置' }));
    expect(screen.getByText('自动维护与手动执行共用同一份结果记录')).toBeTruthy();
    expect(screen.getAllByText('执行间隔（分钟）').length).toBeGreaterThan(0);
    // 插件目录检查的跟随开关存在
    expect(screen.getByText('跟随「软件检查更新」计划')).toBeTruthy();
  });
});
