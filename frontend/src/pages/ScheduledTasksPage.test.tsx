import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  TaskExecutionOutcome,
  TaskJob,
  TaskJobRun,
  TaskPlugin,
  TaskPluginDraft,
  TaskPluginInstallState,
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
  patchTaskPluginEnabled: vi.fn(),
  runTaskJob: vi.fn(),
  stopTaskJob: vi.fn(),
  duplicateTaskJob: vi.fn(),
  deleteTaskJob: vi.fn(),
  clearTaskJobRuns: vi.fn(),
  triggerTaskJobAction: vi.fn(),
  parseTaskPluginScript: vi.fn(),
  importTaskPluginDraft: vi.fn(),
  updateTaskPluginDraft: vi.fn(),
  getTaskPluginDraft: vi.fn(),
  deleteTaskPluginDraft: vi.fn(),
  exportTaskPlugin: vi.fn(),
  activateTaskPluginDraftVersion: vi.fn(),
  deleteTaskPluginDraftVersion: vi.fn(),
  exportTaskJobTemplate: vi.fn(),
  validateTaskJobTemplate: vi.fn(),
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
import { ToastProvider } from '../components/Toast';
import { serializeTaskPluginFile, templateLoginCheckin } from './scheduled/scheduledScriptTemplates';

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

const draft = (overrides: Partial<TaskPluginDraft> & { id: string }): TaskPluginDraft => ({
  name: overrides.id,
  description: '',
  version: '0.1.0',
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
  enabled: false,
  notifyAllowed: false,
  captchaAllowed: false,
  source: 'draft',
  draft: true,
  approved: false,
  runnable: false,
  approvalRequired: true,
  revision: 1,
  activeVersion: '0.1.0',
  versions: [{
    version: '0.1.0', revision: 1, active: true, sha256: 'abcdef0123456789', createdAt: 1, updatedAt: 2, updatedBy: 'admin',
  }],
  createdAt: 1,
  updatedAt: 2,
  updatedBy: 'admin',
  ...overrides,
});

const installState = (
  overrides: Partial<TaskPluginInstallState> & { pluginId: string },
): TaskPluginInstallState => ({
  state: 'enabled',
  disabled: false,
  activeVersion: '1.0.0',
  installedVersions: ['1.0.0'],
  ...overrides,
});

const payload = (
  plugins: TaskPlugin[],
  drafts: TaskPluginDraft[] = [],
  installs: TaskPluginInstallState[] = [],
): TaskPluginsPayload => ({
  plugins,
  drafts,
  installs,
  store: [],
  updates: [],
  proxySupported: false,
});

const TEMPLATE_VALIDATION = {
  valid: true,
  template: {
    schema: 1, kind: 'aigx-schedule-template', pluginId: 'signin', pluginVersion: '1.0.0',
    cronExpression: '0 8 * * *', timezone: 'UTC', timeoutSeconds: 90,
  },
  plugin: {
    pluginId: 'signin', available: true, state: 'ready' as const, runtimeReady: true, version: '1.0.0',
  },
  versionMismatch: false,
  draft: {
    pluginId: 'signin', cronExpression: '0 8 * * *', timezone: 'UTC', timeoutSeconds: 90,
    enabled: false as const,
  },
};

const TEMPLATE_EXPORT = {
  filename: 'schedule-template-signin.json',
  content: JSON.stringify({ pluginId: 'signin', cronExpression: '0 9 * * *' }, null, 2),
  template: {
    schema: 1, kind: 'aigx-schedule-template', pluginId: 'signin', pluginVersion: '1.0.0',
    cronExpression: '0 9 * * *', timezone: 'Asia/Shanghai', timeoutSeconds: 60,
  },
};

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
  mocks.patchTaskPluginEnabled.mockImplementation(async (id: string, enabled: boolean) => plugin({ id, enabled }));
  mocks.runTaskJob.mockResolvedValue({ outcome: outcome(), job: job({ id: 'j1' }) });
  mocks.stopTaskJob.mockResolvedValue(undefined);
  mocks.duplicateTaskJob.mockResolvedValue(job({ id: 'copy' }));
  mocks.deleteTaskJob.mockResolvedValue(undefined);
  mocks.clearTaskJobRuns.mockResolvedValue(undefined);
  mocks.triggerTaskJobAction.mockResolvedValue({ outcome: outcome(), job: job({ id: 'j1' }) });
  mocks.parseTaskPluginScript.mockResolvedValue({
    plugin: plugin({ id: 'draft-a', name: '草稿 A' }),
    rawScript: '/* @agent2api-task-plugin */',
  });
  mocks.importTaskPluginDraft.mockResolvedValue(draft({ id: 'draft-a', name: '草稿 A' }));
  mocks.updateTaskPluginDraft.mockResolvedValue(draft({ id: 'draft-a', revision: 2 }));
  mocks.getTaskPluginDraft.mockResolvedValue({ ...draft({ id: 'draft-a' }), rawScript: 'old-script' });
  mocks.deleteTaskPluginDraft.mockResolvedValue(undefined);
  mocks.exportTaskPlugin.mockResolvedValue({
    filename: 'draft-a-0.1.0.task-plugin.js',
    content: '/* script body */',
    sha256: 'abcdef0123456789',
    version: '0.1.0',
    draft: true,
    approvalRequired: true,
    runnable: false,
  });
  mocks.activateTaskPluginDraftVersion.mockResolvedValue(draft({ id: 'draft-a' }));
  mocks.deleteTaskPluginDraftVersion.mockResolvedValue(draft({ id: 'draft-a' }));
  mocks.exportTaskJobTemplate.mockResolvedValue(TEMPLATE_EXPORT);
  mocks.validateTaskJobTemplate.mockResolvedValue(TEMPLATE_VALIDATION);
});

afterEach(cleanup);

describe('ScheduledTasksPage (A2A 1:1)', () => {
  it('coalesces visibility and timer polls and releases the next poll after a failed read', async () => {
    vi.useFakeTimers();
    try {
      let fail!: (error: Error) => void;
      mocks.getTaskJobsPayload
        .mockResolvedValueOnce({ jobs: [job({ id: 'j1', lastStatus: 'running' })], proxySupported: false })
        .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
        .mockResolvedValueOnce({ jobs: [job({ id: 'j1', lastStatus: 'success' })], proxySupported: false });
      await act(async () => { renderPage(); });
      expect(screen.getByText('运行中')).toBeTruthy();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(mocks.getTaskJobsPayload).toHaveBeenCalledTimes(2);
      await act(async () => { fail(new TypeError('offline')); });
      expect(screen.getByText('运行中')).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(screen.queryByText('运行中')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
      expect(mocks.getTaskJobsPayload).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('prevents a late job poll from reverting the completed status after a full refresh', async () => {
    const active = { jobs: [job({ id: 'j1', lastStatus: 'running' })], proxySupported: false };
    const done = { jobs: [job({ id: 'j1', lastStatus: 'success' })], proxySupported: false };
    let finishFull!: (value: typeof done) => void;
    let finishOld!: (value: typeof active) => void;
    mocks.getTaskJobsPayload.mockResolvedValueOnce(active)
      .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishFull = resolve; }))
      .mockResolvedValue(active);
    await act(async () => { renderPage(); });
    const show = () => document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => { show(); });
    const pollSignal = mocks.getTaskJobsPayload.mock.calls[1][0] as AbortSignal;
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(pollSignal.aborted).toBe(true);
    await act(async () => { show(); });
    expect(mocks.getTaskJobsPayload).toHaveBeenCalledTimes(3);
    await act(async () => { finishFull(done); });
    await act(async () => { finishOld(active); });
    expect(screen.queryByText('运行中')).toBeNull();
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull();
  });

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

  it('shows only the selected plugin’s jobs without starting anything', async () => {
    mocks.getTaskJobsPayload.mockResolvedValue({
      jobs: [job({ id: 'linked-job' }), job({ id: 'unrelated-job', pluginId: 'other' })], proxies: [], proxySupported: false,
    });
    renderPage('/scheduled-tasks?tab=plugins');
    fireEvent.click(await screen.findByRole('button', { name: '查看关联任务' }));
    expect(await screen.findByText('linked-job')).toBeTruthy();
    expect(screen.queryByText('unrelated-job')).toBeNull();
    expect((screen.getByRole('combobox', { name: '按插件筛选' }) as HTMLSelectElement).value).toBe('signin');
    expect(mocks.runTaskJob).not.toHaveBeenCalled();
  });

  it('keeps task and plugin marks local and bound to plugin identity across tabs', async () => {
    const id = 'agent2api-task-newapi-login-checkin';
    mocks.getTaskPluginsPayload.mockResolvedValue(payload([
      plugin({ id, name: 'Check-in', icon: 'https://untrusted.invalid/logo.svg' }),
    ]));
    mocks.getTaskJobsPayload.mockResolvedValue({ jobs: [job({ id: 'gemini', pluginId: id })], proxies: [], proxySupported: false });
    renderPage();
    const row = await screen.findByTestId('scheduled-job-row');
    expect(row.querySelector('img')?.getAttribute('src')).toBe('/providers/newapi.png');
    fireEvent.click(screen.getByRole('button', { name: /任务插件/ }));
    const card = await screen.findByTestId('scheduled-plugin-card');
    expect(card.querySelector('img')?.getAttribute('src')).toBe('/providers/newapi.png');
  });

  it('shows the A2A empty state and switches to the plugins tab', async () => {
    renderPage();

    expect(await screen.findByText('还没有定时任务')).toBeTruthy();
    expect(screen.getByText('已安装 1 个定时任务插件，点击「新建任务」即可添加自动执行计划。')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /任务插件/ }));
    await waitFor(() => expect(screen.getByTestId('scheduled-plugins-tab')).toBeTruthy());
    expect(screen.getByTestId('location').textContent).toBe('/scheduled-tasks?tab=plugins');
    expect(screen.getByTestId('scheduled-plugin-card')).toBeTruthy();
    // 导入任务脚本：可用（导入后只生成停用草稿，不安装、不审批、不运行）
    const importButton = screen.getByRole('button', { name: '导入任务脚本' });
    expect((importButton as HTMLButtonElement).disabled).toBe(false);
    expect(importButton.getAttribute('title')).toContain('停用草稿');
    // 已审批启用的插件不可直接编辑，原因写在 title
    const editButton = screen.getByRole('button', { name: '编辑' });
    expect((editButton as HTMLButtonElement).disabled).toBe(true);
    expect(editButton.getAttribute('title')).toContain('已审批启用的任务插件不可直接编辑');
    // 官方商店：AIGX 无远端商店，诚实空态
    fireEvent.click(screen.getByRole('button', { name: /官方商店/ }));
    expect(screen.getByText('官方商店暂无可用任务插件')).toBeTruthy();
  });

  it('opens a template once from plugin management without creating or running anything', async () => {
    renderPage('/scheduled-tasks?tab=plugins&create=script&ref=plugins');
    const editor = await screen.findByLabelText('任务脚本') as HTMLTextAreaElement;
    expect(editor.value).toContain('@agent2api-task-plugin');
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/scheduled-tasks?tab=plugins&ref=plugins'));
    expect(mocks.importTaskPluginDraft).not.toHaveBeenCalled();
    expect(mocks.createTaskJob).not.toHaveBeenCalled();
  });

  it('opens the script editor with a seed template via 编写脚本任务 and saves it as a disabled draft', async () => {
    renderPage('/scheduled-tasks?tab=plugins');
    await screen.findByTestId('scheduled-plugins-tab');
    const writeBtn = screen.getByRole('button', { name: '编写脚本任务' });
    expect((writeBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(writeBtn);
    const textarea = await screen.findByLabelText('任务脚本') as HTMLTextAreaElement;
    expect(textarea.value).toContain('@agent2api-task-plugin');
    fireEvent.change(textarea, { target: { value: '/* @agent2api-task-plugin */\nexport async function onSchedule() {}' } });
    await waitFor(
      () => expect(mocks.parseTaskPluginScript).toHaveBeenCalledWith('/* @agent2api-task-plugin */\nexport async function onSchedule() {}'),
      { timeout: 5000 },
    );
    fireEvent.click(screen.getByRole('button', { name: '保存为停用草稿' }));
    await waitFor(() => expect(mocks.importTaskPluginDraft).toHaveBeenCalledWith(
      '/* @agent2api-task-plugin */\nexport async function onSchedule() {}',
    ), { timeout: 5000 });
  });

  it('retains the plugin link when the catalog fails and opens it after retry', async () => {
    mocks.getTaskPluginsPayload.mockRejectedValueOnce(new Error('catalog offline'));
    renderPage('/scheduled-tasks?plugin=signin&ref=plugins');
    await screen.findByText('catalog offline');
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/scheduled-tasks?plugin=signin&ref=plugins'));
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByText('新建定时任务')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/scheduled-tasks?ref=plugins'));
  });

  it('opens a linked draft on the plugins tab in one URL change after retry', async () => {
    mocks.getTaskPluginsPayload.mockRejectedValueOnce(new Error('catalog offline'))
      .mockResolvedValueOnce(payload([], [draft({ id: 'draft-a' })]));
    renderPage('/scheduled-tasks?draft=draft-a&ref=plugins');
    await screen.findByText('catalog offline');
    expect(screen.getByTestId('location').textContent).toContain('draft=draft-a');
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByDisplayValue('old-script')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/scheduled-tasks?ref=plugins&tab=plugins'));
    expect(mocks.getTaskPluginDraft).toHaveBeenCalledTimes(1);
  });

  it('does not open two dialogs when a draft link also has a plugin parameter', async () => {
    mocks.getTaskPluginsPayload.mockResolvedValue(payload([plugin({ id: 'signin' })], [draft({ id: 'draft-a' })]));
    renderPage('/scheduled-tasks?draft=draft-a&plugin=signin');
    await screen.findByDisplayValue('old-script');
    expect(screen.queryByText('新建定时任务')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/scheduled-tasks?tab=plugins'));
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

    fireEvent.click(screen.getByRole('switch', { name: '启用定时任务：早间签到' }));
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
    await waitFor(() => expect(mocks.listTaskJobRuns).toHaveBeenCalledWith('j1', 50, expect.any(AbortSignal)));
    expect(await screen.findByText('[log] tick 1')).toBeTruthy();
    expect(screen.getByText('手动运行')).toBeTruthy();
    expect(screen.getByText('按钮 · Echo')).toBeTruthy();
    expect(screen.getByText('boom')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '清空记录' }));
    expect(await screen.findByText('清空运行记录')).toBeTruthy();
    expect(mocks.clearTaskJobRuns).not.toHaveBeenCalled();
    mocks.listTaskJobRuns.mockResolvedValueOnce([run({ id: 3, status: 'running', output: 'still in flight' })]);
    fireEvent.click(screen.getByRole('button', { name: '确认清空' }));
    await waitFor(() => expect(mocks.clearTaskJobRuns).toHaveBeenCalledWith('j1'));
    await screen.findByText('still in flight');
    expect(screen.queryByText('[log] tick 1')).toBeNull();
  });

  it('does not let a late response from a closed history dialog replace another job’s receipts', async () => {
    mocks.getTaskJobsPayload.mockResolvedValue({ jobs: [job({ id: 'j1' }), job({ id: 'j2' })], proxies: [], proxySupported: false });
    let finish!: (value: TaskJobRun[]) => void;
    mocks.listTaskJobRuns.mockImplementationOnce(() => new Promise<TaskJobRun[]>((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce([run({ id: 2, jobId: 'j2', output: 'job two output' })]);
    renderPage();
    const first = (await screen.findByText('j1')).closest('tr')!;
    fireEvent.click(within(first).getByRole('button', { name: '记录' }));
    fireEvent.click(await screen.findByRole('button', { name: '完成' }));
    const second = screen.getByText('j2').closest('tr')!;
    fireEvent.click(within(second).getByRole('button', { name: '记录' }));
    await screen.findByText('job two output');
    await act(async () => { finish([run({ id: 1, output: 'late job one output' })]); });
    expect(screen.queryByText('late job one output')).toBeNull();
    expect(screen.getByText('job two output')).toBeTruthy();
  });

  it('distinguishes failed or mixed-job history responses from verified empty history; retry is read-only', async () => {
    mocks.getTaskJobsPayload.mockResolvedValue({ jobs: [job({ id: 'j1' })], proxies: [], proxySupported: false });
    mocks.listTaskJobRuns.mockRejectedValueOnce(new Error('读取超时'))
      .mockResolvedValueOnce([run({ id: 3, jobId: 'other', output: 'wrong job receipt' })])
      .mockResolvedValueOnce([]);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: '记录' }));
    await screen.findByText('读取超时');
    expect(screen.queryByText('暂无运行记录')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText('日志加载失败，请重试');
    expect(screen.queryByText('wrong job receipt')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText('暂无运行记录');
    expect(mocks.clearTaskJobRuns).not.toHaveBeenCalled();
    expect(mocks.runTaskJob).not.toHaveBeenCalled();
  });

  it('surfaces backend failures instead of an empty list', async () => {
    mocks.getTaskPluginsPayload.mockRejectedValue(new Error('当前部署未启用定时任务接口（503）'));
    mocks.getTaskJobsPayload.mockRejectedValue(new Error('当前部署未启用定时任务接口（503）'));
    renderPage();
    expect((await screen.findByRole('alert')).textContent).toBe('当前部署未启用定时任务接口（503）');
  });

  it('imports a single-file script as a disabled draft and never offers 新建任务 on drafts', async () => {
    mocks.getTaskPluginsPayload
      .mockResolvedValueOnce(payload([plugin({ id: 'signin', name: '每日签到' })]))
      .mockResolvedValue(payload(
        [plugin({ id: 'signin', name: '每日签到' })],
        [draft({ id: 'draft-a', name: '草稿 A' })],
      ));
    renderPage('/scheduled-tasks?tab=plugins');
    await screen.findByTestId('scheduled-plugins-tab');

    fireEvent.click(screen.getAllByRole('button', { name: '导入任务脚本' })[0]);
    const textarea = await screen.findByLabelText('任务脚本');
    fireEvent.change(textarea, { target: { value: '/* @agent2api-task-plugin */ export async function onSchedule() {}' } });
    await waitFor(
      () => expect(mocks.parseTaskPluginScript).toHaveBeenCalledWith('/* @agent2api-task-plugin */ export async function onSchedule() {}'),
      { timeout: 2000 },
    );
    expect(await screen.findByText(/默认 Cron：/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '保存为停用草稿' }));
    await waitFor(() => expect(mocks.importTaskPluginDraft).toHaveBeenCalledWith(
      '/* @agent2api-task-plugin */ export async function onSchedule() {}',
    ));

    const card = await screen.findByTestId('scheduled-draft-card');
    expect(within(card).getByText('草稿 · 未批准')).toBeTruthy();
    expect(within(card).getByText('不可运行')).toBeTruthy();
    expect(within(card).queryByRole('button', { name: '新建任务' })).toBeNull();
    expect(within(card).getByRole('button', { name: '编辑' })).toBeTruthy();
    expect(within(card).getByRole('button', { name: '版本管理' })).toBeTruthy();
    expect(within(card).getByRole('button', { name: '导出' })).toBeTruthy();
    expect(within(card).getByRole('button', { name: '删除草稿' })).toBeTruthy();
  });

  it('edits a draft with expectedRevision and refreshes on a 409 conflict', async () => {
    mocks.getTaskPluginsPayload.mockResolvedValue(payload(
      [plugin({ id: 'signin', name: '每日签到' })],
      [draft({ id: 'draft-a', name: '草稿 A', revision: 3 })],
    ));
    mocks.updateTaskPluginDraft.mockRejectedValueOnce(
      Object.assign(new Error('草稿版本已变化，请刷新后重试'), { status: 409 }),
    );
    mocks.getTaskPluginDraft
      .mockResolvedValueOnce({ ...draft({ id: 'draft-a', revision: 3 }), rawScript: 'old-script' })
      .mockResolvedValue({ ...draft({ id: 'draft-a', revision: 4 }), rawScript: 'new-script' });
    renderPage('/scheduled-tasks?tab=plugins');

    const card = await screen.findByTestId('scheduled-draft-card');
    fireEvent.click(within(card).getByRole('button', { name: '编辑' }));
    const textarea = await screen.findByLabelText('任务脚本');
    expect((textarea as HTMLTextAreaElement).value).toBe('old-script');
    fireEvent.change(textarea, { target: { value: 'new-script' } });
    await waitFor(() => expect(mocks.parseTaskPluginScript).toHaveBeenCalledWith('new-script'), { timeout: 2000 });
    await waitFor(
      () => expect((screen.getByRole('button', { name: '保存为停用草稿' }) as HTMLButtonElement).disabled).toBe(false),
      { timeout: 2000 },
    );

    fireEvent.click(screen.getByRole('button', { name: '保存为停用草稿' }));
    await waitFor(() => expect(mocks.updateTaskPluginDraft).toHaveBeenCalledWith('draft-a', 'new-script', 3));
    // 409：重新读取草稿拿到最新修订号，保留编辑器里的脚本
    await waitFor(() => expect(mocks.getTaskPluginDraft).toHaveBeenCalledTimes(2));
    expect((screen.getByLabelText('任务脚本') as HTMLTextAreaElement).value).toBe('new-script');
  });

  it('manages draft versions: activate, export, delete and last-version guard', async () => {
    mocks.getTaskPluginsPayload.mockResolvedValue(payload(
      [plugin({ id: 'signin', name: '每日签到' })],
      [draft({
        id: 'draft-a',
        revision: 2,
        activeVersion: '0.2.0',
        versions: [
          { version: '0.1.0', revision: 1, active: false, sha256: '111111111111', createdAt: 1, updatedAt: 2, updatedBy: 'admin' },
          { version: '0.2.0', revision: 2, active: true, sha256: '222222222222', createdAt: 3, updatedAt: 4, updatedBy: 'admin' },
        ],
      })],
    ));
    renderPage('/scheduled-tasks?tab=plugins');
    const card = await screen.findByTestId('scheduled-draft-card');
    fireEvent.click(within(card).getByRole('button', { name: '版本管理' }));
    expect(await screen.findByText(/版本管理 ·/)).toBeTruthy();
    const rows = screen.getAllByTestId('scheduled-draft-version');
    expect(rows).toHaveLength(2);
    expect((within(rows[1]).getByRole('button', { name: '设为当前' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(within(rows[0]).getByRole('button', { name: '导出' }));
    await waitFor(() => expect(mocks.exportTaskPlugin).toHaveBeenCalledWith('draft-a', '0.1.0', 'draft'));
    expect(await screen.findByTestId('scheduled-export-content')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: '关闭' }).slice(-1)[0]);

    fireEvent.click(within(rows[0]).getByRole('button', { name: '设为当前' }));
    await waitFor(() => expect(mocks.activateTaskPluginDraftVersion).toHaveBeenCalledWith('draft-a', '0.1.0'));
    fireEvent.click(within(rows[0]).getByRole('button', { name: '删除版本' }));
    expect(await screen.findByText('删除草稿版本')).toBeTruthy();
    expect(mocks.deleteTaskPluginDraftVersion).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(mocks.deleteTaskPluginDraftVersion).toHaveBeenCalledWith('draft-a', '0.1.0'));

    cleanup();
    mocks.getTaskPluginsPayload.mockResolvedValue(payload(
      [plugin({ id: 'signin', name: '每日签到' })],
      [draft({ id: 'draft-a' })],
    ));
    renderPage('/scheduled-tasks?tab=plugins');
    const single = await screen.findByTestId('scheduled-draft-card');
    fireEvent.click(within(single).getByRole('button', { name: '版本管理' }));
    const row = await screen.findByTestId('scheduled-draft-version');
    const deleteButton = within(row).getByRole('button', { name: '删除版本' }) as HTMLButtonElement;
    expect(deleteButton.disabled).toBe(true);
    expect(deleteButton.getAttribute('title')).toContain('不能删除草稿的最后一个版本');
  });

  it('exports a draft and deletes it after confirmation', async () => {
    mocks.getTaskPluginsPayload
      .mockResolvedValueOnce(payload(
        [plugin({ id: 'signin', name: '每日签到' })],
        [draft({ id: 'draft-a', name: '草稿 A' })],
      ))
      .mockResolvedValue(payload([plugin({ id: 'signin', name: '每日签到' })]));
    renderPage('/scheduled-tasks?tab=plugins');
    const card = await screen.findByTestId('scheduled-draft-card');

    fireEvent.click(within(card).getByRole('button', { name: '导出' }));
    await waitFor(() => expect(mocks.exportTaskPlugin).toHaveBeenCalledWith('draft-a', '0.1.0', 'draft'));
    expect((await screen.findByTestId('scheduled-export-content')).textContent).toBe('/* script body */');
    expect(screen.getByText(/仅导出草稿脚本头部与脚本体/)).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: '关闭' }).slice(-1)[0]);

    fireEvent.click(within(card).getByRole('button', { name: '删除草稿' }));
    expect(await screen.findByText('删除脚本草稿')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(mocks.deleteTaskPluginDraft).toHaveBeenCalledWith('draft-a'));
  });

  it('does not present a same-id draft as an export of the enabled task plugin', async () => {
    mocks.getTaskPluginsPayload.mockResolvedValue(payload([plugin({ id: 'signin' })]));
    const receipt = {
      filename: 'signin-1.0.0.task-plugin.js', content: 'enabled script',
      version: '1.0.0', sha256: 'abcdef0123456789', draft: false, approvalRequired: false, runnable: true,
    };
    mocks.exportTaskPlugin.mockResolvedValueOnce({ ...receipt, draft: true }).mockResolvedValueOnce(receipt);
    render(<ToastProvider><MemoryRouter initialEntries={['/scheduled-tasks?tab=plugins']}>
      <ScheduledTasksPage />
    </MemoryRouter></ToastProvider>);
    const card = await screen.findByTestId('scheduled-plugin-card');
    const exportButton = within(card).getByRole('button', { name: '导出' });
    fireEvent.click(exportButton);
    await screen.findByText('导出任务脚本失败：signin');
    expect(mocks.exportTaskPlugin).toHaveBeenCalledWith('signin', '1.0.0', 'installed');
    expect(screen.queryByTestId('scheduled-export-content')).toBeNull();
    fireEvent.click(exportButton);
    expect((await screen.findByTestId('scheduled-export-content')).textContent).toBe('enabled script');
  });

  it('separates 失败 / 已停止 / 结果未知 / 执行中 in the job table and history', async () => {
    mocks.getTaskJobsPayload.mockResolvedValue({
      jobs: [
        job({ id: 'j1', name: '成功任务', lastStatus: 'success' }),
        job({ id: 'j2', name: '失败任务', lastStatus: 'failed', lastError: 'boom' }),
        job({ id: 'j3', name: '停止任务', lastStatus: 'uncertain', lastFailureCode: 'cancelled', lastError: '用户已停止任务' }),
        job({ id: 'j4', name: '未知任务', lastStatus: 'uncertain', lastFailureCode: 'interrupted', lastError: '进程中断' }),
        job({ id: 'j5', name: '运行任务', lastStatus: 'running' }),
      ],
      proxies: [],
      proxySupported: false,
    });
    renderPage();
    await screen.findByText('停止任务');
    expect(screen.getByText('成功')).toBeTruthy();
    expect(screen.getByText('失败')).toBeTruthy();
    expect(screen.getByText('已停止')).toBeTruthy();
    expect(screen.getByText('结果未知')).toBeTruthy();
    expect(screen.getByText('运行中')).toBeTruthy();
    expect(screen.getByText('结果未知').closest('[title]')?.getAttribute('title')).toBe('进程中断');
  });

  it('shows 已停止 / 结果未知 badges in run history', async () => {
    mocks.getTaskJobsPayload.mockResolvedValue({
      jobs: [job({ id: 'j1', name: '早间签到' })],
      proxies: [],
      proxySupported: false,
    });
    mocks.listTaskJobRuns.mockResolvedValue([
      run({ id: 1, status: 'uncertain', failureCode: 'cancelled', error: '用户已停止任务' }),
      run({ id: 2, status: 'uncertain', failureCode: 'interrupted', error: '进程中断' }),
    ]);
    renderPage();
    await screen.findByText('早间签到');
    fireEvent.click(screen.getByRole('button', { name: '记录' }));
    await screen.findByText(/运行记录 · 早间签到/);
    expect(await screen.findByText('已停止')).toBeTruthy();
    expect(screen.getByText('结果未知').closest('[title]')?.getAttribute('title')).toContain('不会自动重跑');
  });

  it('toggles installed task plugins via enabled PATCH and keeps disabled items manageable', async () => {
    const rows = [
      plugin({ id: 'signin', name: '每日签到', enabled: true, runtimeReady: true }),
      plugin({ id: 'mail', name: '邮件任务', enabled: false, runtimeReady: false }),
    ];
    mocks.getTaskPluginsPayload.mockImplementation(async () => payload(rows));
    mocks.patchTaskPluginEnabled.mockImplementation(async (id: string, enabled: boolean) => {
      const index = rows.findIndex((item) => item.id === id);
      rows[index] = { ...rows[index], enabled };
      return rows[index];
    });

    renderPage();
    fireEvent.click(screen.getByRole('button', { name: /任务插件/ }));
    // 停用项仍出现在任务插件列表中，不被过滤隐藏
    expect(await screen.findAllByTestId('scheduled-plugin-card')).toHaveLength(2);

    const onSwitch = screen.getByRole('switch', { name: '启停 每日签到' });
    expect(onSwitch.getAttribute('aria-checked')).toBe('true');
    mocks.patchTaskPluginEnabled.mockClear();
    fireEvent.click(onSwitch);
    await waitFor(() => expect(mocks.patchTaskPluginEnabled).toHaveBeenCalledWith('signin', false));
    await waitFor(() => {
      expect(screen.getByRole('switch', { name: '启停 每日签到' }).getAttribute('aria-checked')).toBe('false');
    });

    const offSwitch = screen.getByRole('switch', { name: '启停 邮件任务' });
    expect(offSwitch.getAttribute('aria-checked')).toBe('false');
    const offCard = screen.getAllByTestId('scheduled-plugin-card').find((el) => el.textContent?.includes('邮件任务'));
    expect(offCard).toBeTruthy();
    expect((within(offCard as HTMLElement).getByRole('button', { name: '新建任务' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(offSwitch);
    await waitFor(() => expect(mocks.patchTaskPluginEnabled).toHaveBeenCalledWith('mail', true));
    await waitFor(() => {
      expect(screen.getByRole('switch', { name: '启停 邮件任务' }).getAttribute('aria-checked')).toBe('true');
    });
  });

  it('classifies unavailable job plugins as 未安装 / 已停用 / 运行器未就绪', async () => {
    mocks.getTaskPluginsPayload.mockResolvedValue(payload(
      [plugin({ id: 'signin', name: '每日签到' })],
      [],
      [
        installState({ pluginId: 'gone', state: 'disabled', disabled: true }),
        installState({ pluginId: 'broken', state: 'enabled' }),
      ],
    ));
    mocks.getTaskJobsPayload.mockResolvedValue({
      jobs: [
        job({ id: 'j1', name: '停用插件任务', pluginId: 'gone' }),
        job({ id: 'j2', name: '未安装插件任务', pluginId: 'nope' }),
        job({ id: 'j3', name: '运行器任务', pluginId: 'broken' }),
      ],
      proxies: [],
      proxySupported: false,
    });
    renderPage();
    await screen.findByText('停用插件任务');
    expect(screen.getByText('插件已停用')).toBeTruthy();
    expect(screen.getByText('插件未安装')).toBeTruthy();
    expect(screen.getByText('运行器未就绪')).toBeTruthy();

    const row = screen.getByText('停用插件任务').closest('tr') as HTMLElement;
    const runButton = within(row).getByRole('button', { name: '运行' }) as HTMLButtonElement;
    expect(runButton.disabled).toBe(true);
    expect(runButton.getAttribute('title')).toBe('插件已停用');
  });

  it('exports a schedule template without job values or secrets', async () => {
    mocks.getTaskJobsPayload.mockResolvedValue({
      jobs: [job({ id: 'j1', name: '早间签到' })],
      proxies: [],
      proxySupported: false,
    });
    renderPage();
    await screen.findByText('早间签到');
    fireEvent.click(screen.getByRole('button', { name: '模板' }));
    await waitFor(() => expect(mocks.exportTaskJobTemplate).toHaveBeenCalledWith('j1'));
    expect((await screen.findByTestId('scheduled-export-content')).textContent).toBe(TEMPLATE_EXPORT.content);
    expect(screen.getByText(/调度模板只包含 Cron、时区、超时与插件身份/)).toBeTruthy();
  });

  it('imports a schedule template into a disabled draft prefill', async () => {
    renderPage();
    await screen.findByText('还没有定时任务');
    const input = screen.getByLabelText('导入调度模板文件');
    const file = new File(
      [JSON.stringify({ pluginId: 'signin', cronExpression: '0 8 * * *', timezone: 'UTC', timeoutSeconds: 90 })],
      'template.json',
      { type: 'application/json' },
    );
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(mocks.validateTaskJobTemplate).toHaveBeenCalledWith({
      pluginId: 'signin', cronExpression: '0 8 * * *', timezone: 'UTC', timeoutSeconds: 90,
    }));
    expect(await screen.findByText('新建定时任务')).toBeTruthy();
    expect((screen.getByLabelText('任务名称') as HTMLInputElement).value).toBe('每日签到');
    expect((screen.getByLabelText('定时规则（Cron）') as HTMLInputElement).value).toBe('0 8 * * *');
    expect((screen.getByLabelText('超时（秒）') as HTMLInputElement).value).toBe('90');

    fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(mocks.createTaskJob).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'signin',
      cronExpression: '0 8 * * *',
      timezone: 'UTC',
      timeoutSeconds: 90,
      enabled: false,
    })));
  });

  it('opens a portable template locally without validating or creating a server job', async () => {
    render(<MemoryRouter><ToastProvider><ScheduledTasksPage /></ToastProvider></MemoryRouter>);
    await screen.findByText('还没有定时任务');
    const raw = { schemaVersion: 1, kind: 'aigx.task-schedule', pluginId: 'signin',
      cronExpression: '0 8 * * *', timezone: 'UTC', timeoutSeconds: 90 };
    const upload = (value: object) => fireEvent.change(screen.getByLabelText('导入调度模板文件'), {
      target: { files: [new File([JSON.stringify(value)], 'schedule.json')] },
    });
    upload({ ...raw, enabled: true });
    await screen.findByText('调度模板格式不正确，或未找到唯一启用的对应任务插件。');
    upload(raw);
    expect(await screen.findByText('新建定时任务')).toBeTruthy();
    expect(mocks.validateTaskJobTemplate).not.toHaveBeenCalled();
    expect(mocks.createTaskJob).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(mocks.createTaskJob).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'signin', enabled: false, timezone: 'UTC', timeoutSeconds: 90,
    })));
  });

  it('shows honest availability when a template targets an unavailable plugin', async () => {
    mocks.validateTaskJobTemplate.mockResolvedValue({
      ...TEMPLATE_VALIDATION,
      plugin: { pluginId: 'gone', available: false, state: 'disabled', runtimeReady: false, version: '1.0.0' },
      draft: { ...TEMPLATE_VALIDATION.draft, pluginId: 'gone', enabled: false },
    });
    renderPage();
    await screen.findByText('还没有定时任务');
    const input = screen.getByLabelText('导入调度模板文件');
    const file = new File(
      [JSON.stringify({ pluginId: 'gone', cronExpression: '0 8 * * *' })],
      'template.json',
      { type: 'application/json' },
    );
    fireEvent.change(input, { target: { files: [file] } });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('插件已停用');
    // 插件不可用时只预填、不能保存（能存停用草稿不等于能运行）
    expect((screen.getByRole('button', { name: '保存配置' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('switch', { name: '启用定时调度' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('renders mobile job cards at <=767px with unique switch and proxy aria labels', async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(max-width: 767px)',
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      onchange: null,
      dispatchEvent: vi.fn(),
    }));
    try {
      mocks.getTaskJobsPayload.mockResolvedValue({
        jobs: [
          job({ id: 'j1', name: '早间签到' }),
          job({ id: 'j2', name: '晚间巡检', enabled: false }),
        ],
        proxies: [],
        proxySupported: false,
      });
      renderPage();
      expect(await screen.findByTestId('scheduled-job-cards')).toBeTruthy();
      expect(screen.queryByRole('table')).toBeNull();
      expect(screen.getAllByTestId('scheduled-job-card')).toHaveLength(2);
      expect(screen.getByRole('switch', { name: '启用定时任务：早间签到' })).toBeTruthy();
      expect(screen.getByRole('switch', { name: '启用定时任务：晚间巡检' })).toBeTruthy();
      expect(screen.getByRole('combobox', { name: '网络代理：早间签到' })).toBeTruthy();
      expect(screen.getByRole('combobox', { name: '网络代理：晚间巡检' })).toBeTruthy();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('filters jobs by status and resets filters in both jobs and plugins empty states', async () => {
    mocks.getTaskJobsPayload.mockResolvedValue({
      jobs: [
        job({ id: 'j1', name: '正常任务', enabled: true, lastStatus: 'success' }),
        job({ id: 'j2', name: '停用任务', enabled: false, lastStatus: null }),
        job({ id: 'j3', name: '异常任务', enabled: true, lastStatus: 'failed', lastError: 'boom' }),
      ],
      proxies: [],
      proxySupported: false,
    });
    renderPage('/scheduled-tasks');
    await screen.findByText('正常任务');

    const statusSelect = screen.getByRole('combobox', { name: '按状态筛选' });
    fireEvent.change(statusSelect, { target: { value: 'error' } });
    expect(screen.queryByText('正常任务')).toBeNull();
    expect(screen.queryByText('停用任务')).toBeNull();
    expect(screen.getByText('异常任务')).toBeTruthy();

    fireEvent.change(screen.getByRole('searchbox', { name: '搜索任务名称或插件' }), { target: { value: 'no-match' } });
    expect(await screen.findByTestId('scheduled-jobs-empty')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重置筛选' }));
    expect(await screen.findByText('正常任务')).toBeTruthy();
    expect(screen.getByText('停用任务')).toBeTruthy();
    expect(screen.getByText('异常任务')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /任务插件/ }));
    await screen.findByTestId('scheduled-plugins-tab');
    // 无重复「刷新」「导入任务脚本」按钮
    expect(screen.getAllByRole('button', { name: '刷新' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: '导入任务脚本' })).toHaveLength(1);

    fireEvent.change(screen.getByRole('searchbox', { name: '搜索任务插件' }), { target: { value: 'zzz' } });
    expect(await screen.findByText('没有符合筛选条件的任务插件')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重置筛选' }));
    expect(await screen.findByTestId('scheduled-plugin-card')).toBeTruthy();
  });

  it('does not re-run cron preview on name/timeout edits and preserves minimum timeout when cleared', async () => {
    renderPage();
    await screen.findByText('还没有定时任务');
    fireEvent.click(screen.getAllByRole('button', { name: '新建任务' })[0]);
    await waitFor(() => expect(mocks.previewTaskCron).toHaveBeenCalledTimes(1), { timeout: 2000 });

    fireEvent.change(screen.getByLabelText('任务名称'), { target: { value: '改个名字' } });
    const timeoutInput = screen.getByLabelText('超时（秒）') as HTMLInputElement;
    fireEvent.change(timeoutInput, { target: { value: '' } });
    expect(Number(timeoutInput.value)).toBeGreaterThanOrEqual(1);
    fireEvent.change(timeoutInput, { target: { value: '120' } });

    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(mocks.previewTaskCron).toHaveBeenCalledTimes(1);

    // 清空 cron 应禁用保存
    fireEvent.change(screen.getByLabelText('定时规则（Cron）'), { target: { value: '  ' } });
    expect((screen.getByRole('button', { name: '保存配置' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('disables Save when draft plugin runtime is not ready and uses a Button for script file picking', async () => {
    mocks.getTaskPluginsPayload.mockResolvedValue(payload(
      [plugin({ id: 'slow', name: '未就绪插件', runtimeReady: false })],
      [draft({ id: 'd1', name: '草稿1' })],
    ));
    renderPage('/scheduled-tasks?plugin=slow');
    expect(await screen.findByText('新建定时任务')).toBeTruthy();
    expect((screen.getByRole('button', { name: '保存配置' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getAllByRole('button', { name: '关闭' }).slice(-1)[0]);
    fireEvent.click(screen.getByRole('button', { name: /任务插件/ }));
    await screen.findByTestId('scheduled-plugins-tab');
    // 全部计数包含草稿
    expect(screen.getByRole('button', { name: /全部\s*2/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '导入任务脚本' }));
    const pickButton = await screen.findByRole('button', { name: '读取本地脚本文件' });
    expect(pickButton.tagName).toBe('BUTTON');
  });

  it('editor has visual / info / code tabs, templates and an honest preview-disabled notice', async () => {
    mocks.getTaskPluginsPayload.mockResolvedValue({ ...payload([plugin({ id: 'signin', name: '每日签到' })]), previewSupported: false });
    // 让 /parse 返回模板声明：可视化视图据此渲染真实动作按钮。
    const seeded = templateLoginCheckin();
    mocks.parseTaskPluginScript.mockImplementation(async (raw: string) => ({ plugin: seeded, rawScript: raw }));
    renderPage('/scheduled-tasks?tab=plugins');
    await screen.findByTestId('scheduled-plugins-tab');
    fireEvent.click(screen.getByRole('button', { name: '导入任务脚本' }));
    // 三页签 + 试跑入口关闭并说明原因
    expect(await screen.findByRole('tab', { name: '可视化界面' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '信息与权限' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '脚本代码' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '试跑定时入口' })).toBeNull();
    expect(screen.getByTestId('scheduled-preview-unsupported').textContent).toContain('不试跑未审批脚本');
    const textarea = screen.getByLabelText('任务脚本') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: serializeTaskPluginFile(seeded) } });
    await waitFor(() => expect(textarea.value).toContain('账密登录与定时签到'));
    // 解析完成后「同步到界面」，可视化视图列出模板的输入项与动作按钮标识
    const sync = await screen.findByRole('button', { name: '同步到界面' });
    fireEvent.click(sync);
    expect(await screen.findByTestId('scheduled-script-visual')).toBeTruthy();
    expect(screen.getByDisplayValue('账号 / 邮箱')).toBeTruthy();
    expect(screen.getByDisplayValue('login')).toBeTruthy();
    expect(screen.getByText('表单输入项')).toBeTruthy();
    expect(mocks.runTaskJob).not.toHaveBeenCalled();
    expect(mocks.triggerTaskJobAction).not.toHaveBeenCalled();
  });

  it('ignores stale concurrent load responses via sequence guard and AbortController', async () => {
    let resolveFirst!: (val: TaskPluginsPayload) => void;
    const firstPromise = new Promise<TaskPluginsPayload>((resolve) => { resolveFirst = resolve; });
    const capturedSignals: AbortSignal[] = [];

    mocks.getTaskPluginsPayload.mockImplementation((signal?: AbortSignal) => {
      if (signal) capturedSignals.push(signal);
      if (capturedSignals.length === 1) return firstPromise;
      return Promise.resolve(payload([plugin({ id: 'fresh', name: '最新插件' })]));
    });
    mocks.getTaskJobsPayload.mockImplementation((signal?: AbortSignal) => {
      if (signal && capturedSignals.length === 1) {
        return new Promise(() => undefined);
      }
      return Promise.resolve({
        jobs: [job({ id: 'j-fresh', name: '最新任务', pluginId: 'fresh' })],
        proxies: [],
        proxySupported: false,
      });
    });

    renderPage();
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByText('最新任务')).toBeTruthy();
    expect(capturedSignals[0]?.aborted).toBe(true);

    resolveFirst(payload([plugin({ id: 'stale', name: '过期插件' })]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByText('最新任务')).toBeTruthy();
    expect(screen.queryByText('过期插件')).toBeNull();
  });

  it('tracks concurrent busy jobs independently via Set', async () => {
    let resolveFirstRun!: () => void;
    let resolveSecondRun!: () => void;
    mocks.getTaskJobsPayload.mockResolvedValue({
      jobs: [
        job({ id: 'j1', name: '任务一' }),
        job({ id: 'j2', name: '任务二' }),
        job({ id: 'j3', name: '任务三' }),
      ],
      proxies: [],
      proxySupported: false,
    });
    mocks.runTaskJob.mockImplementation((id: string) => {
      if (id === 'j1') return new Promise((resolve) => { resolveFirstRun = () => resolve({ outcome: outcome(), job: job({ id: 'j1' }) }); });
      return new Promise((resolve) => { resolveSecondRun = () => resolve({ outcome: outcome(), job: job({ id: 'j2' }) }); });
    });
    renderPage();
    await screen.findByText('任务一');
    const rows = screen.getAllByTestId('scheduled-job-row');
    fireEvent.click(within(rows[0]).getByRole('button', { name: '运行' }));
    fireEvent.click(within(rows[1]).getByRole('button', { name: '运行' }));

    expect((within(rows[0]).getByRole('button', { name: '运行' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(rows[1]).getByRole('button', { name: '运行' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(rows[2]).getByRole('button', { name: '运行' }) as HTMLButtonElement).disabled).toBe(false);

    resolveFirstRun();
    await waitFor(() => expect((within(rows[0]).getByRole('button', { name: '运行' }) as HTMLButtonElement).disabled).toBe(false));
    expect((within(rows[1]).getByRole('button', { name: '运行' }) as HTMLButtonElement).disabled).toBe(true);

    resolveSecondRun();
    await waitFor(() => expect((within(rows[1]).getByRole('button', { name: '运行' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('shows clipboard error fallback in export dialog when copy fails', async () => {
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    });
    try {
      mocks.getTaskJobsPayload.mockResolvedValue({
        jobs: [job({ id: 'j1', name: '早间签到' })],
        proxies: [],
        proxySupported: false,
      });
      renderPage();
      await screen.findByText('早间签到');
      fireEvent.click(screen.getByRole('button', { name: '模板' }));
      await screen.findByTestId('scheduled-export-content');
      fireEvent.click(screen.getByRole('button', { name: '复制内容' }));
      expect((await screen.findByRole('alert')).textContent).toContain('复制失败');
    } finally {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: originalClipboard });
    }
  });

  it('opens the draft script editor from /scheduled-tasks?tab=plugins&draft=<id> deep link', async () => {
    mocks.getTaskPluginsPayload.mockResolvedValue(
      payload([plugin({ id: 'signin', name: '每日签到' })], [draft({ id: 'draft-a', name: '草稿 A' })]),
    );
    renderPage('/scheduled-tasks?tab=plugins&draft=draft-a');
    await waitFor(() => expect(mocks.getTaskPluginDraft).toHaveBeenCalledWith('draft-a'));
    expect(await screen.findByDisplayValue('old-script')).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toBe('/scheduled-tasks?tab=plugins');
    });
  });

  it('opens script editor prefilled with template from 编写脚本任务 button in empty jobs state', async () => {
    renderPage('/scheduled-tasks');
    await screen.findByTestId('scheduled-jobs-empty');
    fireEvent.click(screen.getByRole('button', { name: '编写脚本任务' }));
    await waitFor(() => expect(mocks.parseTaskPluginScript).toHaveBeenCalled(), { timeout: 3000 });
    const scriptArg = mocks.parseTaskPluginScript.mock.calls[0]?.[0] as string;
    expect(scriptArg).toContain('@agent2api-task-plugin');
    expect(scriptArg).toContain('login-checkin');
  });
});
