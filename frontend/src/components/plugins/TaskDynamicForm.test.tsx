import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { TaskExecutionOutcome, TaskPluginAction, TaskPluginField } from '../../api/taskPlugins';
import TaskDynamicForm from './TaskDynamicForm';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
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

const action = (overrides: Partial<TaskPluginAction> & { id: string; label: string }): TaskPluginAction => ({
  variant: 'outline',
  placement: 'footer',
  attachToField: null,
  confirm: null,
  cooldownSeconds: null,
  ...overrides,
});

const manifest = {
  fields: [
    field({ key: 'account', label: '账号', type: 'text', required: true }),
    field({ key: 'token', label: '令牌', type: 'password', secret: true }),
    field({ key: 'retries', label: '重试', type: 'number', min: 0, max: 10, unit: '次' }),
    field({ key: 'notify', label: '通知', type: 'switch' }),
    field({ key: 'mode', label: '模式', type: 'select', options: [{ value: 'daily', label: '每日' }, { value: 'hourly', label: '每小时' }] }),
    field({ key: 'format', label: '格式', type: 'segmented', options: [{ value: 'json', label: 'JSON' }, { value: 'text', label: '文本' }] }),
    field({ key: 'tags', label: '标签', type: 'multiselect', options: [{ value: 'a', label: '甲' }, { value: 'b', label: '乙' }] }),
    field({ key: 'notes', label: '备注', type: 'textarea', group: 'advanced' }),
    field({ key: 'extra', label: '额外', type: 'text', when: { key: 'mode', equals: 'hourly' } }),
  ],
  actions: [
    action({ id: 'refresh', label: '刷新', variant: 'default' }),
    action({ id: 'purge', label: '销毁', variant: 'destructive', confirm: '确定销毁？' }),
    action({ id: 'apply', label: '应用', placement: 'inline', attachToField: 'account' }),
  ],
  statusFields: [{ key: 'last_checkin', label: '上次签到' }],
};

const outcome = (overrides: Partial<TaskExecutionOutcome> = {}): TaskExecutionOutcome => ({
  success: true,
  uncertain: false,
  durationMs: 12,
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

it('renders every declared field type, status values and advanced fields', () => {
  render(
    <TaskDynamicForm
      manifest={manifest}
      values={{ account: 'alice', retries: 3, notify: true, format: 'text', tags: ['a'], mode: 'daily' }}
      statusSummary={{ last_checkin: '已登录', extra: '额外值' }}
      onChange={vi.fn()}
    />,
  );
  expect((screen.getByLabelText('账号') as HTMLInputElement).value).toBe('alice');
  expect(screen.getByRole('switch', { name: '通知' }).getAttribute('aria-checked')).toBe('true');
  expect(screen.getByLabelText('重试').getAttribute('type')).toBe('number');
  expect(screen.getByText('次')).toBeTruthy();
  expect((screen.getByLabelText('模式') as HTMLSelectElement).value).toBe('daily');
  expect(screen.getByRole('radio', { name: '文本' }).getAttribute('aria-checked')).toBe('true');
  expect(screen.getByRole('checkbox', { name: '甲' }).hasAttribute('checked')).toBe(true);
  expect(screen.getByRole('checkbox', { name: '乙' }).hasAttribute('checked')).toBe(false);
  expect(screen.getByText('高级选项（{{n}} 项）')).toBeTruthy();
  expect(screen.getByLabelText('备注')).toBeTruthy();
  expect(screen.queryByLabelText('额外')).toBeNull();
  expect(screen.getByText('上次签到')).toBeTruthy();
  expect(screen.getByText('已登录')).toBeTruthy();
  expect(screen.getByText('额外值')).toBeTruthy();
});

it('reveals conditional fields only when their when condition matches', () => {
  const { rerender } = render(
    <TaskDynamicForm manifest={manifest} values={{ mode: 'hourly' }} onChange={vi.fn()} />,
  );
  expect(screen.getByLabelText('额外')).toBeTruthy();
  rerender(<TaskDynamicForm manifest={manifest} values={{ mode: 'daily' }} onChange={vi.fn()} />);
  expect(screen.queryByLabelText('额外')).toBeNull();
});

it('never echoes a saved secret and routes clearing through onClearSecret', () => {
  const onChange = vi.fn();
  const onClearSecret = vi.fn();
  render(
    <TaskDynamicForm
      manifest={manifest}
      values={{}}
      savedSecrets={{ token: true }}
      onChange={onChange}
      onClearSecret={onClearSecret}
    />,
  );
  const token = screen.getByLabelText('令牌') as HTMLInputElement;
  expect(token.value).toBe('');
  expect(token.getAttribute('type')).toBe('password');
  expect(screen.getByText('已加密保存')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '清空' }));
  expect(onClearSecret).toHaveBeenCalledWith('token');
  fireEvent.change(token, { target: { value: 'new-secret' } });
  expect(onChange).toHaveBeenCalledWith('token', 'new-secret');
});

it('triggers footer and inline actions, requiring confirmation when declared', async () => {
  const onTriggerAction = vi.fn().mockResolvedValue(undefined);
  render(
    <TaskDynamicForm manifest={manifest} values={{ account: 'alice' }} onChange={vi.fn()} onTriggerAction={onTriggerAction} />,
  );
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  expect(onTriggerAction).toHaveBeenCalledWith(manifest.actions[0]);
  fireEvent.click(screen.getByRole('button', { name: '应用' }));
  expect(onTriggerAction).toHaveBeenCalledWith(manifest.actions[2]);
  fireEvent.click(screen.getByRole('button', { name: '销毁' }));
  expect(onTriggerAction).toHaveBeenCalledTimes(2);
  const dialog = screen.getByRole('alertdialog', { name: '销毁' });
  expect(within(dialog).getByText('确定销毁？')).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '确认执行' }));
  expect(onTriggerAction).toHaveBeenCalledWith(manifest.actions[1]);
});

it('does not render action buttons without an authorized trigger handler', () => {
  render(<TaskDynamicForm manifest={manifest} values={{}} onChange={vi.fn()} />);
  expect(screen.queryByRole('button', { name: '刷新' })).toBeNull();
  expect(screen.queryByRole('button', { name: '应用' })).toBeNull();
});

it('shows real outcome QR, text and uncertain state without fabricating images', () => {
  const qr = 'data:image/svg+xml;base64,PHN2Zy8+';
  const { rerender } = render(
    <TaskDynamicForm
      manifest={{ ...manifest, fields: [], actions: [] }}
      values={{}}
      onChange={vi.fn()}
      outcome={outcome({ qrText: 'otpauth://fixture', qrImageDataUrl: qr, message: '扫码完成' })}
    />,
  );
  expect(screen.getByRole('img', { name: '交互二维码或验证图' }).getAttribute('src')).toBe(qr);
  expect(screen.getByText('otpauth://fixture')).toBeTruthy();
  expect(screen.getByText('扫码完成')).toBeTruthy();
  expect(screen.getByText('成功')).toBeTruthy();
  expect(screen.getByText('该任务插件未声明表单字段。')).toBeTruthy();

  rerender(
    <TaskDynamicForm
      manifest={{ ...manifest, fields: [], actions: [] }}
      values={{}}
      onChange={vi.fn()}
      outcome={outcome({ success: false, uncertain: true, error: '超时', imageDataUrl: 'javascript:alert(1)' })}
    />,
  );
  expect(screen.queryByRole('img')).toBeNull();
  expect(screen.getByText('结果不确定')).toBeTruthy();
  expect(screen.getByText('结果不确定，不会自动重试')).toBeTruthy();
  expect(screen.getByText('超时')).toBeTruthy();
});
