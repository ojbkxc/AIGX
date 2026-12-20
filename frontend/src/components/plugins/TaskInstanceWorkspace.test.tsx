import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { TaskExecutionOutcome, TaskPluginField } from '../../api/taskPlugins';
import TaskInstanceWorkspace, { type Instance } from './TaskInstanceWorkspace';
import type { TaskFormManifest } from './taskFormValues';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => params
      ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name] ?? ''))
      : key,
  }),
}));
afterEach(cleanup);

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

const instance: Instance = {
  id: 'task-1',
  revision: '8',
  name: 'Fixture',
  enabled: true,
  draft: { cron: '0 8 * * *', timezone: 'UTC', values: { location: 'local' }, clearSecrets: [] },
};

const manifest: TaskFormManifest = {
  fields: [
    field({ key: 'account', label: '账号', type: 'text', required: true }),
    field({ key: 'count', label: '次数', type: 'number' }),
    field({ key: 'token', label: '令牌', type: 'password', secret: true }),
    field({ key: 'notes', label: '备注', type: 'textarea', group: 'advanced' }),
  ],
  actions: [],
  statusFields: [{ key: 'last', label: '上次状态' }],
};

it('shows no fabricated instance, history or controls without data', () => {
  render(<TaskInstanceWorkspace />);
  expect(screen.getByRole('status').textContent).toMatch(/尚未接入/);
  expect(screen.queryByRole('button')).toBeNull();
});

it('binds a local draft to its actual instance revision only on explicit save', async () => {
  const save = vi.fn().mockResolvedValue(undefined);
  render(<TaskInstanceWorkspace instances={[instance]} gateway={{ save }} />);
  fireEvent.change(screen.getByLabelText('Cron'), { target: { value: '0 9 * * *' } });
  expect(save).not.toHaveBeenCalled();
  expect((screen.getByRole('button', { name: '运行' }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存' })); });
  expect(save).toHaveBeenCalledWith({ kind: 'save', id: 'task-1', revision: '8', draft: { ...instance.draft, cron: '0 9 * * *' } });
});

it('requires a separate delete confirmation and renders only provided history', async () => {
  const remove = vi.fn().mockResolvedValue(undefined);
  render(<TaskInstanceWorkspace instances={[{ ...instance, history: [{ id: 'run-1', status: 'failed', summary: 'Fixture failure' }] }]}
    gateway={{ delete: remove }} />);
  expect(screen.getByText('Fixture failure')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '删除' }));
  expect(remove).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认删除' })); });
  expect(remove).toHaveBeenCalledWith({ kind: 'delete', id: 'task-1', revision: '8' });
});

it('requires explicit approved version and schedule before creating a disabled instance', async () => {
  const submit = vi.fn().mockResolvedValue(undefined);
  const run = vi.fn();
  render(<TaskInstanceWorkspace instances={[]} gateway={{ run }}
    creation={{ approved: [{ pluginId: 'fixture', version: 'v2' }], submit }} />);
  const create = screen.getByRole('button', { name: '创建任务' }) as HTMLButtonElement;
  const select = screen.getByRole('combobox') as HTMLSelectElement;
  expect(select.value).toBe('');
  expect(create.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Cron'), { target: { value: '0 9 * * *' } });
  fireEvent.change(screen.getByLabelText('计划时区'), { target: { value: 'UTC' } });
  expect(create.disabled).toBe(true);
  fireEvent.change(select, { target: { value: JSON.stringify(['fixture', 'v2']) } });
  expect(submit).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(create); });
  expect(submit).toHaveBeenCalledWith({ pluginId: 'fixture', version: 'v2', cron: '0 9 * * *', timezone: 'UTC', enabled: false, values: {} });
  expect(run).not.toHaveBeenCalled();
});

it('renders declared fields on create and validates required values before submitting', async () => {
  const submit = vi.fn().mockResolvedValue(undefined);
  const createManifest: TaskFormManifest = {
    fields: [
      field({ key: 'account', label: '账号', type: 'text', required: true, defaultValue: 'seed' }),
      field({ key: 'token', label: '令牌', type: 'password', secret: true }),
    ],
    actions: [],
    statusFields: [],
  };
  render(<TaskInstanceWorkspace instances={[]}
    creation={{ approved: [{ pluginId: 'fixture', version: 'v2', manifest: createManifest }], submit }} />);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: JSON.stringify(['fixture', 'v2']) } });
  expect((screen.getByLabelText('账号') as HTMLInputElement).value).toBe('seed');
  fireEvent.change(screen.getByLabelText('Cron'), { target: { value: '0 9 * * *' } });
  fireEvent.change(screen.getByLabelText('计划时区'), { target: { value: 'UTC' } });
  fireEvent.change(screen.getByLabelText('账号'), { target: { value: '' } });
  const create = screen.getByRole('button', { name: '创建任务' }) as HTMLButtonElement;
  expect(create.disabled).toBe(true);
  expect(screen.getByText('请填写必填项：账号')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('账号'), { target: { value: 'alice' } });
  expect(create.disabled).toBe(false);
  await act(async () => { fireEvent.click(create); });
  expect(submit).toHaveBeenCalledWith({
    pluginId: 'fixture', version: 'v2', cron: '0 9 * * *', timezone: 'UTC', enabled: false,
    values: { account: 'alice' },
  });
});

it('only exposes enable for disabled instances with explicit adapter capability', async () => {
  const enable = vi.fn().mockResolvedValue(undefined);
  const disabled = { ...instance, enabled: false };
  const { rerender } = render(<TaskInstanceWorkspace instances={[disabled]} />);
  expect(screen.queryByRole('button', { name: '启用' })).toBeNull();
  rerender(<TaskInstanceWorkspace instances={[disabled]} gateway={{ enable }} />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '启用' })); });
  expect(enable).toHaveBeenCalledWith({ kind: 'enable', id: 'task-1', revision: '8' });
});

it('shows supplied schedule and run evidence; clearing history requires its current revision', async () => {
  const clearHistory = vi.fn().mockResolvedValue(undefined);
  const row = { ...instance, nextAt: '2026-12-21T08:00:00Z', historyRevision: 'h1',
    history: [{id:'r1', status:'succeeded' as const, trigger:'schedule' as const, durationMs:250}] };
  const { rerender } = render(<TaskInstanceWorkspace instances={[row]} gateway={{ clearHistory }}/>);
  expect(screen.getByText(row.nextAt)).toBeTruthy();
  fireEvent.click(screen.getByText('执行记录'));
  expect(screen.getByText(/250 ms/)).toBeTruthy();
  fireEvent.click(screen.getByText('清空记录'));
  rerender(<TaskInstanceWorkspace instances={[{...row, historyRevision:'h2'}]} gateway={{clearHistory}}/>);
  expect(screen.queryByText('确认清空记录')).toBeNull();
  fireEvent.click(screen.getByText('清空记录'));
  await act(async () => { fireEvent.click(screen.getByText('确认清空记录')); });
  expect(clearHistory).toHaveBeenCalledWith({id:row.id, revision:'8', historyRevision:'h2'});
});

it('labels an uncertain run distinctly from success and failure', () => {
  const row = { ...instance, history: [{ id: 'r1', status: 'uncertain' as const, summary: 'interrupted' }] };
  render(<TaskInstanceWorkspace instances={[row]} />);
  fireEvent.click(screen.getByText('执行记录'));
  expect(screen.getByText(/结果不确定/)).toBeTruthy();
  expect(screen.getByText('interrupted')).toBeTruthy();
});

it('renders manifest fields and status, edits values and saves the merged draft', async () => {
  const save = vi.fn().mockResolvedValue(undefined);
  const row: Instance = {
    ...instance,
    manifest,
    draft: { cron: '0 8 * * *', timezone: 'UTC', values: { account: 'alice', count: 2, legacy: 'keep' }, clearSecrets: [] },
    savedSecrets: { token: true },
    statusSummary: { last: '已登录' },
  };
  render(<TaskInstanceWorkspace instances={[row]} gateway={{ save }} />);
  expect(screen.getByText('上次状态')).toBeTruthy();
  expect(screen.getByText('已登录')).toBeTruthy();
  expect((screen.getByLabelText('账号') as HTMLInputElement).value).toBe('alice');
  expect((screen.getByLabelText('次数') as HTMLInputElement).value).toBe('2');
  expect((screen.getByLabelText('令牌') as HTMLInputElement).value).toBe('');
  expect(screen.getByText('已加密保存')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('账号'), { target: { value: 'bob' } });
  fireEvent.change(screen.getByLabelText('次数'), { target: { value: '7' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存' })); });
  expect(save).toHaveBeenCalledWith({
    kind: 'save', id: 'task-1', revision: '8',
    draft: { cron: '0 8 * * *', timezone: 'UTC', values: { account: 'bob', count: 7, legacy: 'keep' }, clearSecrets: [] },
  });
});

it('keeps a saved secret on empty input and routes clearing through clearSecrets', async () => {
  const save = vi.fn().mockResolvedValue(undefined);
  const row: Instance = {
    ...instance,
    manifest,
    draft: { cron: '0 8 * * *', timezone: 'UTC', values: { account: 'alice' }, clearSecrets: [] },
    savedSecrets: { token: true },
  };
  const { unmount } = render(<TaskInstanceWorkspace instances={[row]} gateway={{ save }} />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存' })); });
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
    draft: expect.objectContaining({ values: { account: 'alice' }, clearSecrets: [] }),
  }));
  unmount();
  save.mockClear();
  render(<TaskInstanceWorkspace instances={[row]} gateway={{ save }} />);
  const tokenField = document.querySelector('[data-field-key="token"]') as HTMLElement;
  fireEvent.click(within(tokenField).getByRole('button', { name: '清空' }));
  expect(within(tokenField).queryByText('已加密保存')).toBeNull();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存' })); });
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
    draft: expect.objectContaining({ values: { account: 'alice', token: '' }, clearSecrets: ['token'] }),
  }));
});

it('submits a new secret value and cancels a pending clear', async () => {
  const save = vi.fn().mockResolvedValue(undefined);
  const row: Instance = {
    ...instance,
    manifest,
    draft: { cron: '0 8 * * *', timezone: 'UTC', values: { account: 'alice' }, clearSecrets: [] },
    savedSecrets: { token: true },
  };
  render(<TaskInstanceWorkspace instances={[row]} gateway={{ save }} />);
  const tokenField = document.querySelector('[data-field-key="token"]') as HTMLElement;
  fireEvent.click(within(tokenField).getByRole('button', { name: '清空' }));
  fireEvent.change(within(tokenField).getByLabelText('令牌'), { target: { value: 'new-secret' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存' })); });
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
    draft: expect.objectContaining({ values: { account: 'alice', token: 'new-secret' }, clearSecrets: [] }),
  }));
});

it('blocks save on missing required fields and reports the missing labels', () => {
  const row: Instance = {
    ...instance,
    manifest,
    draft: { cron: '0 8 * * *', timezone: 'UTC', values: { account: '' }, clearSecrets: [] },
  };
  render(<TaskInstanceWorkspace instances={[row]} gateway={{ save: vi.fn() }} />);
  expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText('请填写必填项：账号')).toBeTruthy();
});

it('triggers declared actions with current values and applies status, patch and QR outcome', async () => {
  const save = vi.fn().mockResolvedValue(undefined);
  const trigger = vi.fn().mockResolvedValue(outcome({
    qrText: 'otpauth://fixture',
    qrImageDataUrl: 'data:image/svg+xml;base64,PHN2Zy8+',
    statusPatch: { last: '已登录' },
    patchForm: { account: 'patched', token: 'must-not-return' },
    message: '扫码完成',
  }));
  const actionManifest: TaskFormManifest = {
    ...manifest,
    actions: [{
      id: 'refresh', label: '刷新', variant: 'default', placement: 'footer', attachToField: null,
      confirm: '确认刷新？', cooldownSeconds: null,
    }],
  };
  const row: Instance = {
    ...instance,
    manifest: actionManifest,
    draft: { cron: '0 8 * * *', timezone: 'UTC', values: { account: 'alice' }, clearSecrets: [] },
    statusSummary: { last: '未登录' },
  };
  render(<TaskInstanceWorkspace instances={[row]} gateway={{ save, action: trigger }} />);
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  expect(trigger).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
  await waitFor(() => expect(trigger).toHaveBeenCalledWith({
    kind: 'action', id: 'task-1', revision: '8', actionId: 'refresh', values: { account: 'alice' },
  }));
  expect(screen.getByRole('img', { name: '交互二维码或验证图' }).getAttribute('src'))
    .toBe('data:image/svg+xml;base64,PHN2Zy8+');
  expect(screen.getByText('otpauth://fixture')).toBeTruthy();
  expect(screen.getByText('扫码完成')).toBeTruthy();
  expect(screen.getByText('已登录')).toBeTruthy();
  expect((screen.getByLabelText('账号') as HTMLInputElement).value).toBe('patched');
  expect((screen.getByLabelText('令牌') as HTMLInputElement).value).toBe('');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存' })); });
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
    draft: expect.objectContaining({ values: { account: 'patched' } }),
  }));
});

it('shows an uncertain run outcome without retrying automatically', async () => {
  const run = vi.fn().mockResolvedValue(outcome({
    success: false, uncertain: true, error: '任务执行超过 30 秒超时上限',
  }));
  render(<TaskInstanceWorkspace instances={[instance]} gateway={{ run }} />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '运行' })); });
  expect(run).toHaveBeenCalledTimes(1);
  expect(screen.getByText('结果不确定')).toBeTruthy();
  expect(screen.getByText('结果不确定，不会自动重试')).toBeTruthy();
  expect(screen.getByText('任务执行超过 30 秒超时上限')).toBeTruthy();
  await act(async () => { await Promise.resolve(); });
  expect(run).toHaveBeenCalledTimes(1);
});

it('surfaces a 409 conflict message and keeps the draft editable', async () => {
  const save = vi.fn().mockRejectedValue(Object.assign(new Error('该定时任务正在执行中，请稍候或先停止'), { status: 409 }));
  render(<TaskInstanceWorkspace instances={[instance]} gateway={{ save }} />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存' })); });
  expect(screen.getByRole('alert').textContent).toBe('操作冲突（409）：该定时任务正在执行中，请稍候或先停止');
  expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(false);
});

it('shows honest empty states when the manifest declares no fields or is unavailable', () => {
  const noFields: TaskFormManifest = { fields: [], actions: [], statusFields: [] };
  const { rerender } = render(
    <TaskInstanceWorkspace instances={[{ ...instance, manifest: noFields }]} />,
  );
  expect(screen.getByText('该任务插件未声明表单字段。')).toBeTruthy();
  rerender(<TaskInstanceWorkspace instances={[instance]} />);
  expect(screen.getByText('插件元数据不可用，无法显示动态字段。')).toBeTruthy();
});

it('scrubs an edited value when a live manifest changes it into a secret but keeps unrelated edits', async () => {
  const save = vi.fn().mockResolvedValue(undefined);
  const existing = {
    ...instance,
    draft: { ...instance.draft, values: { converted: 'old-server-plain', hidden: 17 } },
    manifest: { ...manifest, fields: [field({ key: 'converted', type: 'text' })] },
  };
  const { rerender } = render(<TaskInstanceWorkspace instances={[existing]} gateway={{ save }} />);
  fireEvent.change(screen.getByLabelText('converted', { exact: true }), { target: { value: 'unsaved-plain' } });
  fireEvent.change(screen.getByLabelText('Cron'), { target: { value: '0 9 * * *' } });
  rerender(<TaskInstanceWorkspace instances={[{
    ...existing,
    draft: { ...existing.draft, values: { hidden: 17 } },
    secretMigrationKeys: ['converted'],
    manifest: { ...manifest, fields: [field({ key: 'converted', type: 'password' })] },
  }]} gateway={{ save }} />);

  expect((screen.getByLabelText('converted', { exact: true }) as HTMLInputElement).value).toBe('');
  expect((screen.getByLabelText('Cron') as HTMLInputElement).value).toBe('0 9 * * *');
  expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: '将 converted 留空，不沿用旧值' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存' })); });
  expect(save).toHaveBeenCalledWith({
    kind: 'save', id: 'task-1', revision: '8',
    draft: { ...instance.draft, cron: '0 9 * * *', values: { hidden: 17 } },
  });
});

it('ignores a stale form patch when a pending run crosses a secret classification change', async () => {
  let resolveRun!: (result: TaskExecutionOutcome) => void;
  const run = vi.fn(() => new Promise<TaskExecutionOutcome>(resolve => { resolveRun = resolve; }));
  const original = {
    ...instance,
    manifest: { ...manifest, fields: [field({ key: 'converted', type: 'text' })] },
  };
  const { rerender } = render(<TaskInstanceWorkspace instances={[original]} gateway={{ run }} />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '运行' })); });
  expect(run).toHaveBeenCalledTimes(1);
  rerender(<TaskInstanceWorkspace instances={[{
    ...original,
    manifest: { ...manifest, fields: [field({ key: 'converted', type: 'password' })] },
  }]} gateway={{ run }} />);
  await act(async () => { resolveRun(outcome({ patchForm: { converted: 'late-fixture-value' } })); });
  expect((screen.getByLabelText('converted', { exact: true }) as HTMLInputElement).value).toBe('');
});

for (const intermediate of ['number', 'password', 'same-fields-new-version']) {
  it(`ignores a stale response across a text → ${intermediate} form change`, async () => {
    let resolveRun!: (result: TaskExecutionOutcome) => void;
    const run = vi.fn(() => new Promise<TaskExecutionOutcome>(resolve => { resolveRun = resolve; }));
    const original = {
      ...instance,
      manifest: { ...manifest, sourceKey: 'plugin-v1', fields: [field({ key: 'converted', type: 'text' })] },
    };
    const { rerender } = render(<TaskInstanceWorkspace instances={[original]} gateway={{ run }} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '运行' })); });
    const changed = { ...original, manifest: intermediate === 'same-fields-new-version'
      ? { ...original.manifest, sourceKey: 'plugin-v2' }
      : { ...original.manifest, fields: [field({ key: 'converted', type: intermediate })] } };
    rerender(<TaskInstanceWorkspace instances={[changed]} gateway={{ run }} />);
    // Return to the original contract before the response in the password case (ABA).
    if (intermediate === 'password') rerender(<TaskInstanceWorkspace instances={[original]} gateway={{ run }} />);
    await act(async () => { resolveRun(outcome({ patchForm: { converted: 42 } })); });
    expect((screen.getByLabelText('converted', { exact: true }) as HTMLInputElement).value).toBe('');
  });
}
