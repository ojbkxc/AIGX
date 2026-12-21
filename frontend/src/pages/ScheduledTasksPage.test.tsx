import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  TaskExecutionOutcome,
  TaskJob,
  TaskJobRun,
  TaskPlugin,
  TaskPluginsPayload,
} from '../api/taskPlugins';

const mocks = vi.hoisted(() => ({
  getTaskPluginsPayload: vi.fn(),
  getTaskJobsPayload: vi.fn(),
  previewTaskCron: vi.fn(),
  listTaskJobRuns: vi.fn(),
  createTaskJob: vi.fn(),
  updateTaskJob: vi.fn(),
  patchTaskJob: vi.fn(),
  runTaskJob: vi.fn(),
  stopTaskJob: vi.fn(),
  duplicateTaskJob: vi.fn(),
  deleteTaskJob: vi.fn(),
  clearTaskJobRuns: vi.fn(),
  triggerTaskJobAction: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (value: string, params?: Record<string, unknown>) => {
      if (!params) return value;
      return Object.entries(params).reduce(
        (text, [key, item]) => text.replace(`{{${key}}}`, String(item)),
        value,
      );
    },
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('../api/taskPlugins', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/taskPlugins')>();
  return { ...actual, ...mocks };
});

import ScheduledTasksPage from './ScheduledTasksPage';

const plugin = (overrides: Partial<TaskPlugin> & { id: string }): TaskPlugin => ({
  name: overrides.id,
  description: '',
  version: '1.0.0',
  icon: '',
  defaultCron: '0 9 * * *',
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
  notifyChannel: 'not_configured',
  captchaChannel: 'not_configured',
  enabled: true,
  notifyAllowed: false,
  captchaAllowed: false,
  ...overrides,
});

const job = (overrides: Partial<TaskJob> & { id: string }): TaskJob => ({
  pluginId: 'signin',
  name: overrides.id,
  cronExpression: '0 9 * * *',
  timezone: 'Asia/Shanghai',
  timeoutSeconds: 60,
  proxyId: '',
  enabled: true,
  values: {},
  savedSecrets: {},
  statusSummary: {},
  nextRunAt: 1_800_000_000_000,
  lastRunAt: null,
  lastStatus: null,
  lastDurationMs: null,
  lastError: null,
  createdAt: 1,
  updatedAt: 2,
  ...overrides,
});

const run = (overrides: Partial<TaskJobRun> & { id: number }): TaskJobRun => ({
  jobId: 'j1',
  triggerType: 'manual',
  triggerLabel: '手动',
  status: 'success',
  startedAt: 1_800_000_000_000,
  finishedAt: 1_800_000_001_000,
  durationMs: 1000,
  output: '[log] tick 1',
  error: null,
  ...overrides,
});

const payload = (plugins: TaskPlugin[]): TaskPluginsPayload => ({
  plugins,
  store: [],
  updates: [],
  proxySupported: false,
});

const outcome = (overrides: Partial<TaskExecutionOutcome> = {}): TaskExecutionOutcome => ({
  success: true,
  uncertain: false,
  durationMs: 12,
  output: '',
  error: null,
  message: 'ran:manual:1',
  level: 'info',
  qrText: null,
  qrImageDataUrl: null,
  imageDataUrl: null,
  statusPatch: null,
  patchForm: null,
  storageUpdated: false,
  ...overrides,
});

function LocationProbe(): JSX.Element {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

const renderPage = (initialEntry = '/scheduled-tasks') => render(
  <MemoryRouter initialEntries={[initialEntry]}>
    <ScheduledTasksPage />
    <LocationProbe />
  </MemoryRouter>,
);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getTaskPluginsPayload.mockResolvedValue(payload([plugin({ id: 'signin', name: '每日签到' })]));
  mocks.getTaskJobsPayload.mockResolvedValue({ jobs: [], proxies: [], proxySupported: false });
  mocks.previewTaskCron.mockResolvedValue({ valid: true, nextRunAt: 1_800_000_000_000, nextRuns: [] });
  mocks.listTaskJobRuns.mockResolvedValue([]);
  mocks.createTaskJob.mockResolvedValue(job({ id: 'new-job', name: '新任务' }));
  mocks.updateTaskJob.mockResolvedValue(job({ id: 'j1' }));
  mocks.patchTaskJob.mockResolvedValue(job({ id: 'j1' }));
  mocks.runTaskJob.mockResolvedValue({ outcome: outcome(), job: job({ id: 'j1' }) });
  mocks.stopTaskJob.mockResolvedValue(undefined);
  mocks.duplicateTaskJob.mockResolvedValue(job({ id: 'copy' }));
  mocks.deleteTaskJob.mockResolvedValue(undefined);
  mocks.clearTaskJobRuns.mockResolvedValue(undefined);
  mocks.triggerTaskJobAction.mockResolvedValue({ outcome: outcome(), job: job({ id: 'j1' }) });
});

afterEach(cleanup);

describe('ScheduledTasksPage (A2A 1:1)', () => {
  it('renders the six-column jobs table from real payloads', async () => {
    mocks.getTaskJobsPayload.mockResolvedValue({
      jobs: [
        job({ id: 'j1', name: '早间签到', lastStatus: 'success', lastDurationMs: 1500, lastRunAt: 1_800_000_000_000, statusSummary: { count: '2' } }),
        job({ id: 'j2', name: '失败任务', lastStatus: 'failed', lastError: 'boom' }),
      ],
      proxies: [],
      proxySupported: false,
    });
    mocks.getTaskPluginsPayload.mockResolvedValue(payload([
      plugin({
        id: 'signin',
        name: '每日签到',
        statusFields: [{ key: 'count', label: '次数' }],
      }),
    ]));
    renderPage();

    expect(await screen.findByText('早间签到')).toBeTruthy();
    expect(screen.getByText('失败任务')).toBeTruthy();
    for (const header of ['任务与状态', '执行计划', '网络代理', '最近执行', '启用', '操作']) {
      expect(screen.getByRole('columnheader', { name: header })).toBeTruthy();
    }
    // 插件名徽章 + 状态摘要
    expect(screen.getAllByText('每日签到').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('次数：2')).toBeTruthy();
    expect(screen.getByText('成功')).toBeTruthy();
    expect(screen.getByText('失败')).toBeTruthy();
    expect(screen.getByText('1.5s')).toBeTruthy();
    // 代理列：AIGX 无任务代理池，明确显示不支持而不是假下拉
    expect(screen.getAllByText('AIGX 无任务网络代理').length).toBe(2);
    expect(within(screen.getByRole('group', { name: '定时任务视图切换' })).getByRole('button', { name: /定时任务/ })).toBeTruthy();
  });

  it('shows the A2A empty state and switches to the plugins tab', async () => {
    renderPage();

    expect(await screen.findByText('还没有定时任务')).toBeTruthy();
    expect(screen.getByText('已安装 1 个定时任务插件，点击「新建任务」即可添加自动执行计划。')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /任务插件/ }));
    await waitFor(() => expect(screen.getByTestId('scheduled-plugins-tab')).toBeTruthy());
    expect(screen.getByTestId('location').textContent).toBe('/scheduled-tasks?tab=plugins');
    expect(screen.getByTestId('scheduled-plugin-card')).toBeTruthy();
    // 编写脚本任务：禁用 + 原因
    const scriptButton = screen.getByRole('button', { name: '编写脚本任务' });
    expect((scriptButton as HTMLButtonElement).disabled).toBe(true);
    expect(scriptButton.getAttribute('title')).toContain('不支持在线编写脚本任务');
    // 官方商店：AIGX 无远端商店，诚实空态
    fireEvent.click(screen.getByRole('button', { name: /官方商店/ }));
    expect(screen.getByText('官方商店暂无可用任务插件')).toBeTruthy();
  });

  it('opens directly on ?tab=plugins and pre-opens a new draft from ?plugin=', async () => {
    renderPage('/scheduled-tasks?tab=plugins');
    expect(await screen.findByTestId('scheduled-plugins-tab')).toBeTruthy();

    cleanup();
    renderPage('/scheduled-tasks?plugin=signin');
    expect(await screen.findByText('新建定时任务')).toBeTruthy();
    // 弹窗里预填插件默认名称与 cron
    expect((screen.getByLabelText('任务名称') as HTMLInputElement).value).toBe('每日签到');
    expect((screen.getByLabelText('定时规则（Cron）') as HTMLInputElement).value).toBe('0 9 * * *');
  });

  it('creates a job through the two-column config dialog with cron preview', async () => {
    renderPage();
    await screen.findByText('还没有定时任务');

    fireEvent.click(screen.getAllByRole('button', { name: '新建任务' })[0]);
    expect(await screen.findByText('新建定时任务')).toBeTruthy();
    expect(screen.getByText('通用与调度设置')).toBeTruthy();
    expect(screen.getByText('脚本参数与调试')).toBeTruthy();

    // 260ms 防抖后调用真实 cron-preview
    await waitFor(() => expect(mocks.previewTaskCron).toHaveBeenCalledWith('0 9 * * *', 'Asia/Shanghai'), { timeout: 2000 });
    expect(await screen.findByText(/下次执行：/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('任务名称'), { target: { value: '早间签到' } });
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }));

    await waitFor(() => expect(mocks.createTaskJob).toHaveBeenCalledTimes(1));
    expect(mocks.createTaskJob).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'signin',
      name: '早间签到',
      cronExpression: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      timeoutSeconds: 60,
      proxyId: '',
      enabled: true,
    }));
  });

  it('runs, toggles, duplicates and deletes a job via real endpoints', async () => {
    mocks.getTaskJobsPayload.mockResolvedValue({
      jobs: [job({ id: 'j1', name: '早间签到' })],
      proxies: [],
      proxySupported: false,
    });
    renderPage();
    await screen.findByText('早间签到');

    fireEvent.click(screen.getByRole('button', { name: '运行' }));
    await waitFor(() => expect(mocks.runTaskJob).toHaveBeenCalledWith('j1'));

    fireEvent.click(screen.getByRole('switch', { name: '启用定时任务' }));
    await waitFor(() => expect(mocks.patchTaskJob).toHaveBeenCalledWith('j1', { enabled: false }));

    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    await waitFor(() => expect(mocks.duplicateTaskJob).toHaveBeenCalledWith('j1'));

    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    expect(await screen.findByText('删除定时任务')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(mocks.deleteTaskJob).toHaveBeenCalledWith('j1'));
  });

  it('stops a running job and shows the 停止 action', async () => {
    mocks.getTaskJobsPayload.mockResolvedValue({
      jobs: [job({ id: 'j1', name: '慢任务', lastStatus: 'running' })],
      proxies: [],
      proxySupported: false,
    });
    renderPage();
    await screen.findByText('慢任务');

    const stop = screen.getByRole('button', { name: '停止' });
    fireEvent.click(stop);
    await waitFor(() => expect(mocks.stopTaskJob).toHaveBeenCalledWith('j1'));
    expect(screen.getByText('运行中')).toBeTruthy();
  });

  it('opens the run history dialog and clears runs', async () => {
    mocks.getTaskJobsPayload.mockResolvedValue({
      jobs: [job({ id: 'j1', name: '早间签到' })],
      proxies: [],
      proxySupported: false,
    });
    mocks.listTaskJobRuns.mockResolvedValue([
      run({ id: 1, triggerType: 'manual' }),
      run({ id: 2, triggerType: 'action', triggerLabel: '按钮 · Echo', status: 'failed', error: 'boom', output: '' }),
    ]);
    renderPage();
    await screen.findByText('早间签到');

    fireEvent.click(screen.getByRole('button', { name: '记录' }));
    expect(await screen.findByText(/运行记录 · 早间签到/)).toBeTruthy();
    await waitFor(() => expect(mocks.listTaskJobRuns).toHaveBeenCalledWith('j1', 50));
    expect(await screen.findByText('[log] tick 1')).toBeTruthy();
    expect(screen.getByText('手动运行')).toBeTruthy();
    expect(screen.getByText('按钮 · Echo')).toBeTruthy();
    expect(screen.getByText('boom')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '清空记录' }));
    await waitFor(() => expect(mocks.clearTaskJobRuns).toHaveBeenCalledWith('j1'));
  });

  it('surfaces backend failures instead of an empty list', async () => {
    mocks.getTaskPluginsPayload.mockRejectedValue(new Error('当前部署未启用定时任务接口（503）'));
    mocks.getTaskJobsPayload.mockRejectedValue(new Error('当前部署未启用定时任务接口（503）'));
    renderPage();
    expect((await screen.findByRole('alert')).textContent).toBe('当前部署未启用定时任务接口（503）');
  });
});
