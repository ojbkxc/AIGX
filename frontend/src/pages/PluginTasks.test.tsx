import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { VersionRecord } from '../api/pluginCenter';
import { listPluginInstalls } from '../api/pluginCenter';
import {
  clearTaskJobRuns,
  createTaskJob,
  deleteTaskJob,
  listTaskJobRuns,
  listTaskJobs,
  listTaskPlugins,
  runTaskJob,
  setTaskJobEnabled,
  triggerTaskJobAction,
  updateTaskJob,
  type TaskExecutionOutcome,
  type TaskJob,
  type TaskJobRun,
  type TaskPlugin,
  type TaskPluginField,
} from '../api/taskPlugins';
import PluginTasks from './PluginTasks';

vi.mock('../api/pluginCenter', () => ({ listPluginInstalls: vi.fn() }));
vi.mock('../api/taskPlugins', () => ({
  listTaskPlugins: vi.fn(),
  listTaskJobs: vi.fn(),
  listTaskJobRuns: vi.fn(),
  createTaskJob: vi.fn(),
  updateTaskJob: vi.fn(),
  setTaskJobEnabled: vi.fn(),
  deleteTaskJob: vi.fn(),
  runTaskJob: vi.fn(),
  triggerTaskJobAction: vi.fn(),
  clearTaskJobRuns: vi.fn(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (s: string) => s }) }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const field = (overrides: Partial<TaskPluginField> & { key: string; type: string }): TaskPluginField => ({
  label: overrides.key,
  placeholder: '',
  description: '',
  required: false,
  secret: false,
  group: 'basic',
  defaultValue: null,
  min: null,
  max: null,
  unit: '',
  options: [],
  when: null,
  ...overrides,
});

const outcome = (overrides: Partial<TaskExecutionOutcome> = {}): TaskExecutionOutcome => ({
  success: true,
  uncertain: false,
  durationMs: 10,
  output: '',
  error: null,
  message: null,
  level: null,
  qrText: null,
  qrImageDataUrl: null,
  imageDataUrl: null,
  statusPatch: null,
  patchForm: null,
  storageUpdated: false,
  ...overrides,
});

const record = (category: VersionRecord['category'], installed: boolean) => ({ category, installed,
  version: '1.0', source_id: 'official', archive_bytes: 12 }) as VersionRecord;

const plugin: TaskPlugin = {
  id: 'fixture-task', name: 'Fixture Task', description: 'fixture', version: '1.0.0', icon: '',
  defaultCron: '0 9 * * *', defaultTimezone: 'UTC', defaultTimeout: 30,
  domains: [], declaresNotify: false, declaresCaptcha: false,
  fields: [], actions: [], statusFields: [],
  archiveSha256: 'a'.repeat(64), moduleSha256: 'b'.repeat(64), runtimeReady: true,
  notifyChannel: 'not_configured', captchaChannel: 'not_configured',
};
const job: TaskJob = {
  id: 'job-1', pluginId: 'fixture-task', name: 'Fixture Job', cronExpression: '0 9 * * *',
  timezone: 'UTC', timeoutSeconds: 30, enabled: true, values: { account: 'alice', count: 2 },
  savedSecrets: {}, statusSummary: {}, nextRunAt: Date.UTC(2026, 11, 21, 9), lastRunAt: null,
  lastStatus: null, lastDurationMs: null, lastError: null, createdAt: 1, updatedAt: 2,
};
const run: TaskJobRun = {
  id: 11, jobId: 'job-1', triggerType: 'manual', triggerLabel: '手动', status: 'success',
  startedAt: 1000, finishedAt: 1250, durationMs: 250, output: 'ran', error: null,
};

function readyMocks(jobs: TaskJob[] = [job], runs: TaskJobRun[] = [run]) {
  vi.mocked(listPluginInstalls).mockResolvedValue([]);
  vi.mocked(listTaskPlugins).mockResolvedValue([plugin]);
  vi.mocked(listTaskJobs).mockResolvedValue(jobs);
  vi.mocked(listTaskJobRuns).mockResolvedValue(runs);
}

const mount = () => render(<MemoryRouter><PluginTasks /></MemoryRouter>);

it('separates scheduled package records from task instances and renders real instance evidence', async () => {
  vi.mocked(listPluginInstalls).mockResolvedValue([
    { plugin_id: 'task-signed', revision: 1, active_version: null, state: 'approved', versions: { '1.0': record('scheduled_task', false) } },
    { plugin_id: 'ordinary-provider', revision: 2, active_version: '1.0', state: 'enabled', versions: { '1.0': record('agent', true) } },
  ]);
  vi.mocked(listTaskPlugins).mockResolvedValue([plugin]);
  vi.mocked(listTaskJobs).mockResolvedValue([job]);
  vi.mocked(listTaskJobRuns).mockResolvedValue([run]);
  mount();
  const plugins = screen.getByRole('region', { name: '定时任务插件' });
  expect(await within(plugins).findByText('task-signed')).toBeTruthy();
  expect(within(plugins).getByText('已批准，未安装')).toBeTruthy();
  expect(within(plugins).queryByText('ordinary-provider')).toBeNull();
  expect(within(plugins).getByRole('link', { name: '浏览定时插件目录' }).getAttribute('href'))
    .toBe('/plugin-installations?kind=scheduled_task');
  const jobs = screen.getByRole('region', { name: '任务实例' });
  expect(await within(jobs).findByRole('heading', { name: /Fixture Job/ })).toBeTruthy();
  expect(within(jobs).getByText('Fixture Task')).toBeTruthy();
  expect(within(jobs).getByText('运行器已就绪')).toBeTruthy();
  expect(within(jobs).getByText('2026-12-21T09:00:00.000Z')).toBeTruthy();
  fireEvent.click(within(jobs).getByText('执行记录'));
  expect(within(jobs).getByText(/成功/)).toBeTruthy();
  expect(within(jobs).getByText(/手动运行/)).toBeTruthy();
  expect(within(jobs).getByText(/250 ms/)).toBeTruthy();
  expect(within(jobs).getByText('ran')).toBeTruthy();
  expect(listTaskPlugins).toHaveBeenCalledTimes(1);
  expect(listTaskJobs).toHaveBeenCalledTimes(1);
  expect(listTaskJobRuns).toHaveBeenCalledWith('job-1', 30, expect.anything());
});

it('does not report a failed install-list read as an empty result', async () => {
  vi.mocked(listPluginInstalls).mockRejectedValue({ status: 503 });
  vi.mocked(listTaskPlugins).mockResolvedValue([]);
  vi.mocked(listTaskJobs).mockResolvedValue([]);
  mount();
  expect(await screen.findByText('当前部署未开放定时插件安装记录。')).toBeTruthy();
  expect(screen.queryByText('暂无定时插件安装记录。')).toBeNull();
});

it('reports unavailable task instance API without fabricating empty instances', async () => {
  vi.mocked(listPluginInstalls).mockResolvedValue([]);
  vi.mocked(listTaskPlugins).mockRejectedValue({ status: 503 });
  vi.mocked(listTaskJobs).mockRejectedValue({ status: 503 });
  mount();
  const jobs = screen.getByRole('region', { name: '任务实例' });
  expect(await within(jobs).findByText('当前部署未开放定时任务实例接口。')).toBeTruthy();
  expect(within(jobs).queryByText('暂无记录')).toBeNull();
  expect(within(jobs).queryByRole('button', { name: '创建任务' })).toBeNull();
  expect(within(jobs).queryByRole('button', { name: '保存' })).toBeNull();
});

it('saves the edited draft through the real API and preserves untouched value types', async () => {
  readyMocks();
  vi.mocked(updateTaskJob).mockResolvedValue(job);
  mount();
  const card = (await screen.findByRole('heading', { name: /Fixture Job/ })).closest('article') as HTMLElement;
  fireEvent.change(within(card).getByLabelText('Cron'), { target: { value: '0 10 * * *' } });
  fireEvent.click(within(card).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(updateTaskJob).toHaveBeenCalledWith('job-1', {
    pluginId: 'fixture-task', name: 'Fixture Job', cronExpression: '0 10 * * *', timezone: 'UTC',
    timeoutSeconds: 30, enabled: true, values: { account: 'alice', count: 2 }, clearSecrets: [],
  }));
  await waitFor(() => expect(listTaskJobs).toHaveBeenCalledTimes(2));
});

it('clears history only after explicit confirmation and reloads the list', async () => {
  readyMocks();
  vi.mocked(clearTaskJobRuns).mockResolvedValue(undefined);
  mount();
  const card = (await screen.findByRole('heading', { name: /Fixture Job/ })).closest('article') as HTMLElement;
  fireEvent.click(within(card).getByText('执行记录'));
  fireEvent.click(within(card).getByRole('button', { name: '清空记录' }));
  expect(clearTaskJobRuns).not.toHaveBeenCalled();
  fireEvent.click(within(card).getByRole('button', { name: '确认清空记录' }));
  await waitFor(() => expect(clearTaskJobRuns).toHaveBeenCalledWith('job-1'));
  await waitFor(() => expect(listTaskJobs).toHaveBeenCalledTimes(2));
});

it('creates a disabled instance from the approved plugin list', async () => {
  readyMocks([], []);
  vi.mocked(createTaskJob).mockResolvedValue({ ...job, enabled: false, nextRunAt: null });
  mount();
  const select = (await screen.findByRole('combobox')) as HTMLSelectElement;
  fireEvent.change(select, { target: { value: JSON.stringify(['fixture-task', '1.0.0']) } });
  fireEvent.change(screen.getByLabelText('Cron'), { target: { value: '0 10 * * *' } });
  fireEvent.change(screen.getByLabelText('计划时区'), { target: { value: 'UTC' } });
  fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
  await waitFor(() => expect(createTaskJob).toHaveBeenCalledWith({
    pluginId: 'fixture-task', name: 'Fixture Task', cronExpression: '0 10 * * *', timezone: 'UTC',
    timeoutSeconds: 30, enabled: false, values: {},
  }));
});

it('enables a disabled instance through the real API and reloads', async () => {
  readyMocks([{ ...job, enabled: false, nextRunAt: null }], []);
  vi.mocked(setTaskJobEnabled).mockResolvedValue(job);
  mount();
  const card = (await screen.findByRole('heading', { name: /Fixture Job/ })).closest('article') as HTMLElement;
  fireEvent.click(within(card).getByRole('button', { name: '启用' }));
  await waitFor(() => expect(setTaskJobEnabled).toHaveBeenCalledWith('job-1', true));
  await waitFor(() => expect(listTaskJobs).toHaveBeenCalledTimes(2));
});

it('runs an enabled instance through the real API and shows the returned outcome', async () => {
  readyMocks();
  vi.mocked(runTaskJob).mockResolvedValue({ outcome: outcome({ message: '执行完成' }), job });
  mount();
  const card = (await screen.findByRole('heading', { name: /Fixture Job/ })).closest('article') as HTMLElement;
  fireEvent.click(within(card).getByRole('button', { name: '运行' }));
  await waitFor(() => expect(runTaskJob).toHaveBeenCalledWith('job-1'));
  await waitFor(() => expect(listTaskJobs).toHaveBeenCalledTimes(2));
  expect(within(card).getByText('执行完成')).toBeTruthy();
});

it('requires explicit confirmation before deleting through the real API', async () => {
  readyMocks([{ ...job, enabled: false, nextRunAt: null }], []);
  vi.mocked(deleteTaskJob).mockResolvedValue(undefined);
  mount();
  const card = (await screen.findByRole('heading', { name: /Fixture Job/ })).closest('article') as HTMLElement;
  fireEvent.click(within(card).getByRole('button', { name: '删除' }));
  expect(deleteTaskJob).not.toHaveBeenCalled();
  fireEvent.click(within(card).getByRole('button', { name: '确认删除' }));
  await waitFor(() => expect(deleteTaskJob).toHaveBeenCalledWith('job-1'));
});

const richPlugin: TaskPlugin = {
  ...plugin,
  fields: [
    field({ key: 'account', label: '账号', type: 'text', required: true }),
    field({ key: 'count', label: '次数', type: 'number' }),
    field({ key: 'token', label: '令牌', type: 'password', secret: true }),
  ],
  actions: [
    { id: 'refresh', label: '刷新二维码', variant: 'outline', placement: 'footer', attachToField: null, confirm: '确认刷新？', cooldownSeconds: null },
  ],
  statusFields: [{ key: 'last', label: '上次状态' }],
};

it('edits manifest fields, preserves unrendered values and never sends a blank secret', async () => {
  const richJob: TaskJob = {
    ...job,
    values: { account: 'alice', count: 2, legacy: 'keep', token: 'stored-plaintext' },
    savedSecrets: { token: true },
    statusSummary: { last: '已登录' },
  };
  readyMocks([richJob], []);
  vi.mocked(listTaskPlugins).mockResolvedValue([richPlugin]);
  vi.mocked(updateTaskJob).mockResolvedValue(richJob);
  mount();
  const card = (await screen.findByRole('heading', { name: /Fixture Job/ })).closest('article') as HTMLElement;
  expect(within(card).getByText('上次状态')).toBeTruthy();
  expect(within(card).getByText('已登录')).toBeTruthy();
  expect(within(card).queryByDisplayValue('stored-plaintext')).toBeNull();
  expect((within(card).getByLabelText('令牌') as HTMLInputElement).value).toBe('');
  expect(within(card).getByText('已加密保存')).toBeTruthy();
  fireEvent.change(within(card).getByLabelText('账号'), { target: { value: 'bob' } });
  fireEvent.click(within(card).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(updateTaskJob).toHaveBeenCalledWith('job-1', {
    pluginId: 'fixture-task', name: 'Fixture Job', cronExpression: '0 9 * * *', timezone: 'UTC',
    timeoutSeconds: 30, enabled: true, values: { account: 'bob', count: 2, legacy: 'keep' }, clearSecrets: [],
  }));
});

it('sends typed secret updates and explicit clearSecrets through the real API', async () => {
  const richJob: TaskJob = { ...job, values: { account: 'alice', count: 2 }, savedSecrets: { token: true } };
  readyMocks([richJob], []);
  vi.mocked(listTaskPlugins).mockResolvedValue([richPlugin]);
  vi.mocked(updateTaskJob).mockResolvedValue(richJob);
  const first = mount();
  let card = (await screen.findByRole('heading', { name: /Fixture Job/ })).closest('article') as HTMLElement;
  fireEvent.change(within(card).getByLabelText('令牌'), { target: { value: 's3cret' } });
  fireEvent.click(within(card).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(updateTaskJob).toHaveBeenCalledWith('job-1', expect.objectContaining({
    values: { account: 'alice', count: 2, token: 's3cret' }, clearSecrets: [],
  })));
  first.unmount();
  vi.clearAllMocks();
  readyMocks([richJob], []);
  vi.mocked(listTaskPlugins).mockResolvedValue([richPlugin]);
  vi.mocked(updateTaskJob).mockResolvedValue({ ...richJob, savedSecrets: {} });
  mount();
  card = (await screen.findByRole('heading', { name: /Fixture Job/ })).closest('article') as HTMLElement;
  fireEvent.click(within(card).getByRole('button', { name: '清空' }));
  fireEvent.click(within(card).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(updateTaskJob).toHaveBeenCalledWith('job-1', expect.objectContaining({
    values: { account: 'alice', count: 2 }, clearSecrets: ['token'],
  })));
});

it('creates a task with declared field values and declared defaults', async () => {
  readyMocks([], []);
  vi.mocked(listTaskPlugins).mockResolvedValue([{
    ...richPlugin,
    fields: [
      field({ key: 'account', label: '账号', type: 'text', required: true }),
      field({ key: 'count', label: '次数', type: 'number', defaultValue: 2 }),
      field({ key: 'token', label: '令牌', type: 'password', secret: true }),
    ],
  }]);
  vi.mocked(createTaskJob).mockResolvedValue({ ...job, enabled: false, nextRunAt: null });
  mount();
  const select = (await screen.findByRole('combobox')) as HTMLSelectElement;
  fireEvent.change(select, { target: { value: JSON.stringify(['fixture-task', '1.0.0']) } });
  fireEvent.change(screen.getByLabelText('Cron'), { target: { value: '0 10 * * *' } });
  fireEvent.change(screen.getByLabelText('计划时区'), { target: { value: 'UTC' } });
  expect((screen.getByRole('button', { name: '创建任务' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('账号'), { target: { value: 'new-user' } });
  fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
  await waitFor(() => expect(createTaskJob).toHaveBeenCalledWith({
    pluginId: 'fixture-task', name: 'Fixture Task', cronExpression: '0 10 * * *', timezone: 'UTC',
    timeoutSeconds: 30, enabled: false, values: { account: 'new-user', count: 2 },
  }));
});

it('renders declared actions and posts them to the real action endpoint', async () => {
  const actionPlugin: TaskPlugin = {
    ...richPlugin, fields: [], actions: richPlugin.actions, statusFields: [{ key: 'last', label: '上次状态' }],
  };
  const actionJob: TaskJob = { ...job, values: { account: 'alice', count: 2 }, statusSummary: { last: '未登录' } };
  readyMocks([actionJob], []);
  vi.mocked(listTaskPlugins).mockResolvedValue([actionPlugin]);
  vi.mocked(triggerTaskJobAction).mockResolvedValue({
    outcome: outcome({
      qrText: 'otpauth://fixture',
      qrImageDataUrl: 'data:image/svg+xml;base64,PHN2Zy8+',
      statusPatch: { last: '已登录' },
      message: '扫码完成',
    }),
    job: { ...actionJob, statusSummary: { last: '已登录' } },
  });
  mount();
  const card = (await screen.findByRole('heading', { name: /Fixture Job/ })).closest('article') as HTMLElement;
  expect(within(card).getByText('该任务插件未声明表单字段。')).toBeTruthy();
  fireEvent.click(within(card).getByRole('button', { name: '刷新二维码' }));
  expect(screen.getByText('确认刷新？')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
  await waitFor(() => expect(triggerTaskJobAction).toHaveBeenCalledWith(
    'job-1', 'refresh', { account: 'alice', count: 2 },
  ));
  await waitFor(() => expect(within(card).getByRole('img', { name: '交互二维码或验证图' })).toBeTruthy());
  expect(within(card).getByText('扫码完成')).toBeTruthy();
  expect(within(card).getByText('已登录')).toBeTruthy();
  await waitFor(() => expect(listTaskJobs).toHaveBeenCalledTimes(2));
});
