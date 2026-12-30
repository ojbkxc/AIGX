import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TaskJob, TaskPlugin } from '../../../api/taskPlugins';

const mocks = vi.hoisted(() => ({
  listTaskPlugins: vi.fn(),
  getTaskPluginsPayload: vi.fn(),
  exportTaskPlugin: vi.fn(),
  downloadTextFile: vi.fn(),
  listTaskJobs: vi.fn(),
  runTaskJob: vi.fn(),
  stopTaskJob: vi.fn(),
  patchTaskJob: vi.fn(),
  listTaskJobRuns: vi.fn(),
  exportTaskPluginZip: vi.fn(),
  downloadBase64Zip: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (value: string, values?: Record<string, unknown>) => {
      if (!values) return value;
      return Object.entries(values).reduce((text, [key, item]) => text.replace(`{{${key}}}`, String(item)), value);
    },
    i18n: { language: 'zh' },
  }),
}));
vi.mock('../../../api/taskPlugins', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../api/taskPlugins')>();
  return {
    ...actual,
    listTaskPlugins: mocks.listTaskPlugins,
    getTaskPluginsPayload: mocks.getTaskPluginsPayload,
    exportTaskPlugin: mocks.exportTaskPlugin,
    listTaskJobs: mocks.listTaskJobs,
    runTaskJob: mocks.runTaskJob,
    stopTaskJob: mocks.stopTaskJob,
    patchTaskJob: mocks.patchTaskJob,
    listTaskJobRuns: mocks.listTaskJobRuns,
    exportTaskPluginZip: mocks.exportTaskPluginZip,
  };
});
vi.mock('../../../api/pluginExtras', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../api/pluginExtras')>();
  return {
    ...actual,
    downloadBase64Zip: mocks.downloadBase64Zip,
    downloadTextFile: mocks.downloadTextFile,
  };
});

import ScheduledPane from './ScheduledPane';
import { buildTaskPluginRows } from '../mappers';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const plugin = (overrides: Partial<TaskPlugin> & { id: string }): TaskPlugin => ({
  name: overrides.id,
  description: '',
  version: '1.0.0',
  icon: '',
  defaultCron: '0 8 * * *',
  defaultTimezone: 'Asia/Shanghai',
  defaultTimeout: 60,
  domains: [],
  declaresNotify: false,
  declaresCaptcha: false,
  fields: [],
  actions: [],
  statusFields: [],
  archiveSha256: 'aa',
  moduleSha256: 'bb',
  runtimeReady: true,
  notifyChannel: '',
  captchaChannel: '',
  ...overrides,
});

const job = (overrides: Partial<TaskJob> & { id: string }): TaskJob => ({
  pluginId: 'signin',
  name: overrides.id,
  cronExpression: '0 8 * * *',
  timezone: 'Asia/Shanghai',
  timeoutSeconds: 60,
  enabled: true,
  values: {},
  savedSecrets: {},
  statusSummary: {},
  nextRunAt: 1700000000000,
  lastRunAt: null,
  lastStatus: 'success',
  lastDurationMs: 120,
  lastError: null,
  createdAt: 1,
  updatedAt: 2,
  ...overrides,
});

const renderPane = (query?: string) => {
  mocks.getTaskPluginsPayload.mockImplementation(async () => ({
    plugins: await mocks.listTaskPlugins(),
    drafts: [], updates: [], installs: [], store: [],
    proxySupported: false,
  }));
  return render(<MemoryRouter><ScheduledPane query={query} /></MemoryRouter>);
};

describe('ScheduledPane', () => {
  it.each(['matching', 'version', 'digest', 'state'])('only exposes management and notes for the matching task install (%s)', async (kind) => {
    const task = plugin({ id: 'clock', name: 'Clock', archiveSha256: 'd'.repeat(64) });
    const [record] = buildTaskPluginRows([task]);
    record.installRevision = 7;
    record.installedArchiveSha256 = kind === 'digest' ? 'e'.repeat(64) : task.archiveSha256;
    if (kind === 'version') record.activeVersion = '0.9';
    if (kind === 'state') record.installState = 'disabled';
    record.updateNotes = { version: '2', notes: 'New version' };
    mocks.getTaskPluginsPayload.mockResolvedValue({ plugins: [task], drafts: [], updates: [], installs: [], store: [] });
    mocks.listTaskJobs.mockResolvedValue([]);
    const notes = vi.fn();
    const results = vi.fn();
    render(<MemoryRouter><ScheduledPane scheduledRows={[record]} onOpenDetail={vi.fn()}
      onOpenNotes={notes} onPaneResults={results} /></MemoryRouter>);
    const row = within((await screen.findByText('Clock')).closest('li')!);
    if (kind === 'matching') {
      expect(row.getByRole('button', { name: '管理' })).toBeTruthy();
      fireEvent.click(row.getByRole('button', { name: /更新日志.*v2/ }));
      expect(notes).toHaveBeenCalledWith({ name: 'Clock', version: '2', notes: 'New version' });
    } else {
      expect(row.getByText('安装状态未确认')).toBeTruthy();
      expect(row.queryByRole('button', { name: /管理|更新日志/ })).toBeNull();
      expect(row.queryByRole('link', { name: '新建任务' })).toBeNull();
      expect(results.mock.calls[results.mock.calls.length - 1][0].installedIds.size).toBe(0);
    }
  });

  it('renders real plugins and jobs, and filters by runtime readiness', async () => {
    mocks.listTaskPlugins.mockResolvedValue([
      plugin({ id: 'signin', name: '每日签到' }),
      plugin({ id: 'broken', name: '坏插件', runtimeReady: false }),
    ]);
    mocks.listTaskJobs.mockResolvedValue([
      job({ id: 'j1', name: '早间任务' }),
      job({ id: 'j2', name: '停用任务', enabled: false, lastStatus: 'failed' }),
    ]);
    renderPane();

    expect((await screen.findAllByText('每日签到')).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('早间任务')).toBeTruthy();
    expect(screen.getByText('坏插件')).toBeTruthy();
    expect(screen.getByText('任务插件 2')).toBeTruthy();
    expect(screen.getByText('运行器已就绪 1')).toBeTruthy();
    expect(screen.getByText('任务实例 2')).toBeTruthy();
    expect(screen.getByText('已启用实例 1')).toBeTruthy();
    // A2A openCreateForPlugin 同口径：插件行带 ?plugin= 跳定时任务页预填新建草稿
    const createLinks = screen.getAllByRole('link', { name: '新建任务' });
    expect(createLinks.map((link) => link.getAttribute('href'))).toEqual([
      '/scheduled-tasks?plugin=signin',
      '/scheduled-tasks?plugin=broken',
    ]);

    const pluginRegion = () => screen.getByRole('region', { name: '任务插件' });
    expect(within(pluginRegion()).getByText('每日签到')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '运行器未就绪' }));
    await waitFor(() => expect(within(pluginRegion()).queryByText('每日签到')).toBeNull());
    expect(within(pluginRegion()).getByText('坏插件')).toBeTruthy();
    // 实例所属插件名仍如实显示（插件不在列表时也不隐藏实例）
    expect(screen.getByText('早间任务')).toBeTruthy();
  });

  it('uses the plugin id, not the instance id or label, for both marks', async () => {
    const id = 'agent2api-task-newapi-login-checkin';
    mocks.listTaskPlugins.mockResolvedValue([plugin({ id, name: 'Check-in' })]);
    mocks.listTaskJobs.mockResolvedValue([job({ id: 'unrelated-id', name: 'Gemini', pluginId: id })]);
    renderPane();
    const pluginRow = (await within(screen.getByRole('region', { name: '任务插件' })).findByText('Check-in')).closest('li')!;
    const instanceRow = (await screen.findByText('Gemini')).closest('li')!;
    for (const row of [pluginRow, instanceRow]) {
      expect(row.querySelector('img')?.getAttribute('src')).toBe('/providers/newapi.png');
    }
  });

  it('applies the shared query keyword', async () => {
    mocks.listTaskPlugins.mockResolvedValue([plugin({ id: 'signin', name: '每日签到' })]);
    mocks.listTaskJobs.mockResolvedValue([
      job({ id: 'j1', name: '早间任务' }),
      job({ id: 'j2', name: '晚间任务' }),
    ]);
    renderPane('晚间');

    expect(await screen.findByText('晚间任务')).toBeTruthy();
    expect(screen.queryByText('早间任务')).toBeNull();
    // 插件行也按关键词过滤（“每日签到”不含“晚间”）
    expect(within(screen.getByRole('region', { name: '任务插件' })).queryByText('每日签到')).toBeNull();
  });

  it('surfaces 503 as unavailable instead of an empty list', async () => {
    mocks.listTaskPlugins.mockRejectedValue(Object.assign(new Error('off'), { status: 503 }));
    mocks.listTaskJobs.mockResolvedValue([]);
    renderPane();

    expect(await screen.findByText('任务插件：当前部署未启用该接口。')).toBeTruthy();
    expect(screen.getByText('任务插件 —')).toBeTruthy();
    expect(screen.getByText('运行器已就绪 —')).toBeTruthy();
    expect(screen.getByText('任务实例 0')).toBeTruthy();
    expect(screen.queryByText('任务插件 0')).toBeNull();
    expect(mocks.getTaskPluginsPayload).toHaveBeenCalledTimes(1);
  });

  it('supports in-place job run, stop, toggle enabled, and run history', async () => {
    const sampleJob = job({ id: 'j1', name: '早间任务', enabled: true });
    mocks.listTaskPlugins.mockResolvedValue([plugin({ id: 'signin', name: '每日签到' })]);
    mocks.listTaskJobs.mockResolvedValue([sampleJob]);
    mocks.runTaskJob.mockResolvedValue({
      outcome: {
        success: true,
        uncertain: false,
        durationMs: 55,
        output: 'ok',
        error: null,
        message: null,
        level: null,
        qrText: null,
        qrImageDataUrl: null,
        imageDataUrl: null,
        statusPatch: null,
        patchForm: null,
        storageUpdated: false,
      },
      job: sampleJob,
    });
    mocks.stopTaskJob.mockResolvedValue(undefined);
    mocks.patchTaskJob.mockResolvedValue({ ...sampleJob, enabled: false });
    mocks.listTaskJobRuns.mockResolvedValue([
      {
        id: 1, jobId: 'j1', triggerType: 'manual', triggerLabel: '手动',
        status: 'success', startedAt: 1700000000000, finishedAt: 1700000000055,
        durationMs: 55, output: 'ok', error: null,
      },
    ]);
    renderPane();

    expect(await screen.findByText('早间任务')).toBeTruthy();
    const row = screen.getByText('早间任务').closest('li')!;

    fireEvent.click(within(row).getByRole('button', { name: '立即运行' }));
    expect(await screen.findByText(/已执行任务「早间任务」：success/)).toBeTruthy();
    expect(mocks.runTaskJob).toHaveBeenCalledWith('j1');

    fireEvent.click(within(row).getByRole('button', { name: '停止' }));
    expect(await screen.findByText('已请求停止任务：早间任务')).toBeTruthy();
    expect(mocks.stopTaskJob).toHaveBeenCalledWith('j1');

    fireEvent.click(within(row).getByRole('button', { name: '停用' }));
    expect(await screen.findByText('已停用任务：早间任务')).toBeTruthy();
    expect(mocks.patchTaskJob).toHaveBeenCalledWith('j1', { enabled: false });

    fireEvent.click(within(row).getByRole('button', { name: '运行记录' }));
    expect(await within(row).findByText('55 ms', { exact: false })).toBeTruthy();
    expect(mocks.listTaskJobRuns).toHaveBeenCalledWith('j1', 10, expect.anything());
  });

  it('retries the inline history without running the job or showing another job’s records', async () => {
    mocks.listTaskPlugins.mockResolvedValue([plugin({ id: 'signin' })]);
    mocks.listTaskJobs.mockResolvedValue([job({ id: 'j1', name: 'Alpha' })]);
    mocks.listTaskJobRuns.mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([{ id: 9, jobId: 'other', status: 'foreign receipt' }])
      .mockResolvedValueOnce([]);
    renderPane();
    fireEvent.click(await screen.findByRole('button', { name: '运行记录' }));
    const history = within(await screen.findByRole('region', { name: '运行记录' }));
    await history.findByRole('alert');
    expect(history.queryByText('暂无运行记录。')).toBeNull();
    fireEvent.click(history.getByRole('button', { name: '重试' }));
    await history.findByRole('alert');
    expect(history.queryByText('foreign receipt')).toBeNull();
    fireEvent.click(history.getByRole('button', { name: '重试' }));
    await history.findByText('暂无运行记录。');
    expect(mocks.listTaskJobRuns).toHaveBeenCalledTimes(3);
    expect(mocks.runTaskJob).not.toHaveBeenCalled();
  });

  it('shows an alert with status for non-503 failures', async () => {
    mocks.listTaskPlugins.mockResolvedValue([plugin({ id: 'signin' })]);
    mocks.listTaskJobs.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }));
    renderPane();

    expect((await screen.findByRole('alert')).textContent).toBe('任务实例：读取失败（HTTP 500）。');
    expect(within(screen.getByLabelText('定时任务汇总')).getByText('任务实例 —')).toBeTruthy();
    expect(screen.getByText('已启用 · 任务实例 —')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: '任务插件' })).getByText('任务实例 —')).toBeTruthy();
    expect(screen.queryByText('实例 0')).toBeNull();
  });

  it('exports only the displayed version and rejects a draft returned for an enabled plugin', async () => {
    mocks.listTaskPlugins.mockResolvedValue([plugin({ id: 'signin', version: '1.0.0' })]);
    mocks.listTaskJobs.mockResolvedValue([]);
    const receipt = { filename: 'signin.js', content: 'script', sha256: 'hash', version: '1.0.0',
      draft: false, approvalRequired: false, runnable: true };
    mocks.exportTaskPlugin.mockResolvedValueOnce({ ...receipt, draft: true })
      .mockResolvedValueOnce({ ...receipt, version: '2.0.0' })
      .mockResolvedValueOnce(receipt);
    renderPane();
    const button = await screen.findByRole('button', { name: '导出 .js' });
    fireEvent.click(button);
    await screen.findByText('导出任务脚本失败：signin');
    expect(mocks.exportTaskPlugin).toHaveBeenCalledWith('signin', '1.0.0', 'installed');
    expect(mocks.downloadTextFile).not.toHaveBeenCalled();
    fireEvent.click(button);
    await screen.findByText('导出任务脚本失败：signin');
    expect(mocks.downloadTextFile).not.toHaveBeenCalled();
    fireEvent.click(button);
    await screen.findByText('已导出脚本：signin.js');
    expect(mocks.downloadTextFile).toHaveBeenCalledTimes(1);
    expect(mocks.downloadTextFile).toHaveBeenCalledWith('signin.js', 'script');
  });

  it('shows filtered-empty state with reset button for runtime and enabled filters', async () => {
    mocks.listTaskPlugins.mockResolvedValue([plugin({ id: 'signin', name: '每日签到', runtimeReady: true })]);
    mocks.listTaskJobs.mockResolvedValue([job({ id: 'j1', name: '早间任务', enabled: true })]);
    renderPane();

    await screen.findByText('早间任务');
    fireEvent.click(screen.getByRole('button', { name: '运行器未就绪' }));
    expect(screen.getByText('没有匹配当前筛选条件的定时任务插件。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重置筛选' }));
    expect(within(screen.getByRole('region', { name: '任务插件' })).getByText('每日签到')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '已停用' }));
    expect(screen.getByText('没有匹配当前筛选条件的任务实例。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重置筛选' }));
    expect(screen.getByText('早间任务')).toBeTruthy();
  });

  it('separates ZIP exports for a draft and an installed task with identical IDs and versions', async () => {
    const task = plugin({ id: 'shared', name: 'Installed' });
    mocks.listTaskJobs.mockResolvedValue([]);
    mocks.getTaskPluginsPayload.mockResolvedValue({ plugins: [task], drafts: [
      { ...task, name: 'Working copy', activeVersion: '1.0.0' },
    ], updates: [], installs: [], store: [] });
    const receipt = { filename: 'shared.zip', zipBase64: 'UEsDBBQ=', version: '1.0.0', size: 5, draft: true };
    mocks.exportTaskPluginZip.mockResolvedValueOnce(receipt).mockResolvedValueOnce(receipt);
    render(<MemoryRouter><ScheduledPane /></MemoryRouter>);
    const installed = within((await screen.findByText('Installed')).closest('li')!);
    const draft = within(screen.getByText('Working copy').closest('li')!);
    fireEvent.click(installed.getByRole('button', { name: '导出 ZIP' }));
    expect(await screen.findByText('导出插件包失败。')).toBeTruthy();
    expect(mocks.exportTaskPluginZip).toHaveBeenCalledWith('shared', '1.0.0', undefined, 'installed');
    expect(mocks.downloadBase64Zip).not.toHaveBeenCalled();
    fireEvent.click(draft.getByRole('button', { name: '导出 ZIP' }));
    expect(await screen.findByText('已导出插件包：shared.zip')).toBeTruthy();
    expect(mocks.exportTaskPluginZip).toHaveBeenCalledWith('shared', '1.0.0', undefined, 'draft');
    expect(mocks.downloadBase64Zip).toHaveBeenCalledTimes(1);
    expect(mocks.downloadBase64Zip).toHaveBeenCalledWith('shared.zip', 'UEsDBBQ=', 5);
  });

  it('exports task plugin ZIP via export-zip and surfaces backend errors without fake success', async () => {
    mocks.listTaskPlugins.mockResolvedValue([plugin({ id: 'signin', name: '每日签到' })]);
    mocks.listTaskJobs.mockResolvedValue([]);
    mocks.exportTaskPluginZip.mockResolvedValueOnce({
      filename: 'signin-1.0.0.zip', zipBase64: 'UEsDBBQ=', size: 5, version: '1.0.0', draft: false,
    });
    renderPane();

    const pluginsRegion = await screen.findByRole('region', { name: '任务插件' });
    const exportButtons = await within(pluginsRegion).findAllByRole('button', { name: '导出 ZIP' });
    fireEvent.click(exportButtons[0]);
    await waitFor(() => expect(mocks.downloadBase64Zip).toHaveBeenCalledWith('signin-1.0.0.zip', 'UEsDBBQ=', 5));
    expect(mocks.exportTaskPluginZip).toHaveBeenCalledWith('signin', '1.0.0', undefined, 'installed');
    expect(await screen.findByText('已导出插件包：signin-1.0.0.zip')).toBeTruthy();

    mocks.downloadBase64Zip.mockClear();
    mocks.exportTaskPluginZip.mockRejectedValueOnce(new Error('草稿版本不存在'));
    fireEvent.click(exportButtons[0]);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('草稿版本不存在'));
    expect(mocks.downloadBase64Zip).not.toHaveBeenCalled();
  });
});
