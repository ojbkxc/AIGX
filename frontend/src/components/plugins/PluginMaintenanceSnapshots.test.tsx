import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../api';
import { listPluginSources, type PluginSource } from '../../api/pluginCenter';
import { formatDateTime } from '../../lib/format';
import type { MaintenanceOverviewView } from '../../types';
import PluginMaintenanceSnapshots from './PluginMaintenanceSnapshots';

vi.mock('../../api', () => ({
  api: {
    getMaintenanceOverview: vi.fn(),
    runMaintenance: vi.fn(),
    retryMaintenance: vi.fn(),
    patchScheduledTask: vi.fn(),
  },
}));
vi.mock('../../api/pluginCenter', () => ({ listPluginSources: vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (value: string, opts?: Record<string, string | number>) =>
      value.replace(/\{\{(\w+)\}\}/g, (_, key: string) => String(opts?.[key] ?? '')),
  }),
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const source: PluginSource = {
  id: 'a2a-main', url: 'https://example.invalid/feed', revision: 2, trusted_keys: [],
  snapshot: {
    revision: 4, source_revision: 1, catalog_sha256: 'a'.repeat(64), fetched_at_utc_ms: Date.parse('2026-12-20T00:12:09Z'),
    schema_version: 2, entries: [], omitted_entries: 0, upstream_discovery: { feed_kind: 'official', packages: [] },
  },
};

const startedAt = Date.parse('2026-12-20T06:30:00Z');
const overview = (): { success: true; data: MaintenanceOverviewView } => ({
  success: true,
  data: {
    tasks: [{
      id: 'pluginCatalogCheck', enabled: true, interval: 360, min: 1, max: 1440, running: false,
      lastRunAt: startedAt + 1000, lastResult: '成功 1 个插件，跳过 1，失败 0',
      lastError: null, retryAt: null, nextRunAt: Date.parse('2026-12-20T12:00:00Z'), autoUpdate: false,
    } as MaintenanceOverviewView['tasks'][number]],
    latest: {
      pluginCatalogCheck: {
        id: 'run-1', taskId: 'pluginCatalogCheck', source: 'manual', retryOf: null,
        startedAt, finishedAt: startedAt + 1000, durationMs: 1000, status: 'completed',
        refreshed: 1, skipped: 1, failed: 0, total: 2, error: null, metadata: null,
      },
    },
    records: { items: [], total: 0, offset: 0, limit: 1 },
    retentionDays: 30,
    maxRecords: 100,
  },
});

const mount = () => render(<MemoryRouter><PluginMaintenanceSnapshots /></MemoryRouter>);
const read = () => fireEvent.click(screen.getByRole('button', { name: '读取已保存的目录快照' }));

it('loads only on demand for snapshots and shows the real maintenance task state', async () => {
  vi.mocked(api.getMaintenanceOverview).mockResolvedValue(overview());
  vi.mocked(listPluginSources).mockResolvedValue([source, { ...source, id: 'custom', snapshot: null }]);
  vi.mocked(api.runMaintenance).mockResolvedValue({
    success: true,
    data: {
      id: 'run-2', taskId: 'pluginCatalogCheck', source: 'manual', retryOf: null,
      startedAt, finishedAt: startedAt + 500, durationMs: 500, status: 'completed',
      refreshed: 1, skipped: 1, failed: 0, total: 2, error: null, metadata: null, results: [],
    },
  });
  mount();
  expect(await screen.findByText('自动执行：已启用')).toBeTruthy();
  expect(screen.getByText(/每 360 分钟/)).toBeTruthy();
  expect(screen.getByText(/最近一次检查/)).toBeTruthy();
  expect(screen.getByText('自动升级：未启用（当前版本仅检查并报告可更新，不自动升级插件）')).toBeTruthy();
  expect(listPluginSources).not.toHaveBeenCalled();
  expect(api.getMaintenanceOverview).toHaveBeenCalledTimes(1);

  read();
  const snapshotTime = await screen.findByText(formatDateTime(Date.parse('2026-12-20T00:12:09Z')));
  expect(snapshotTime.getAttribute('datetime')).toBe('2026-12-20T00:12:09.000Z');
  expect(snapshotTime.textContent).not.toContain('UTC');
  const rows = screen.getAllByRole('listitem');
  expect(within(rows[0]).getByText('此快照来自旧的来源配置，请在安装管理核对后手动刷新。')).toBeTruthy();
  expect(within(rows[1]).getByText('尚无目录快照')).toBeTruthy();
  expect(screen.getByRole('link', { name: '前往安装管理' }).getAttribute('href')).toBe('/plugin-installations');
  expect(listPluginSources).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole('button', { name: '立即执行插件目录检查' }));
  expect(await screen.findByText('插件目录检查已完成')).toBeTruthy();
  expect(api.runMaintenance).toHaveBeenCalledWith('pluginCatalogCheck');
  expect(api.getMaintenanceOverview).toHaveBeenCalledTimes(2);
});

it('distinguishes unavailable and failed snapshot reads from an empty list', async () => {
  vi.mocked(api.getMaintenanceOverview).mockResolvedValue(overview());
  vi.mocked(listPluginSources).mockRejectedValueOnce({ status: 503 }).mockRejectedValueOnce(new Error('network'));
  mount(); read();
  expect(await screen.findByText('当前部署未开放插件目录快照查询。')).toBeTruthy();
  read();
  expect((await screen.findByRole('alert')).textContent).toBe('无法读取已保存的插件目录快照。');
  expect(screen.queryByText('没有已配置的插件源。请先添加 HTTPS 插件源。')).toBeNull();
});

it('reports real maintenance status failures instead of showing fake toggles', async () => {
  vi.mocked(api.getMaintenanceOverview).mockRejectedValueOnce({ status: 404 });
  mount();
  expect(await screen.findByText('当前后端未提供插件目录检查状态接口。')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '立即执行插件目录检查' })).toBeNull();
  expect(screen.queryByRole('button', { name: '启用自动执行' })).toBeNull();
});

it('shows an explicit missing-task state when overview omits pluginCatalogCheck', async () => {
  vi.mocked(api.getMaintenanceOverview).mockResolvedValue({
    success: true,
    data: { ...overview().data, tasks: [], latest: {} },
  });
  mount();
  expect(await screen.findByText('当前后端未提供 pluginCatalogCheck 维护任务。')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '立即执行插件目录检查' })).toBeNull();
});

it('reloads maintenance overview when refreshTrigger changes', async () => {
  vi.mocked(api.getMaintenanceOverview).mockResolvedValue(overview());
  const { rerender } = render(<MemoryRouter><PluginMaintenanceSnapshots refreshTrigger={0} /></MemoryRouter>);
  expect(await screen.findByText('自动执行：已启用')).toBeTruthy();
  expect(api.getMaintenanceOverview).toHaveBeenCalledTimes(1);
  rerender(<MemoryRouter><PluginMaintenanceSnapshots refreshTrigger={1} /></MemoryRouter>);
  expect(await screen.findByText('自动执行：已启用')).toBeTruthy();
  expect(api.getMaintenanceOverview).toHaveBeenCalledTimes(2);
});

it('runs only the advertised Magpie catalog task on manual request', async () => {
  const response = overview();
  const catalogTask = response.data.tasks[0];
  if (!catalogTask) throw new Error('Missing maintenance fixture task');
  response.data.tasks.push({ ...catalogTask, id: 'magpiePluginCheck' });
  vi.mocked(api.getMaintenanceOverview).mockResolvedValue(response);
  mount();
  const button = await screen.findByRole('button', { name: '立即刷新 Magpie 清单' });
  expect(api.runMaintenance).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(api.runMaintenance).toHaveBeenCalledTimes(1);
  expect(api.runMaintenance).toHaveBeenCalledWith('magpiePluginCheck');
  expect(await screen.findByText('已提交 Magpie 清单刷新，请查看运行结果')).toBeTruthy();
});
