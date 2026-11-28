/**
 * 定时任务插件：纯函数与动态表单的渲染行为。
 *
 * 覆盖：
 * - `defaultValuesForPlugin` 按 8 种控件生成默认值（switch=false / multiselect=[] /
 *   segmented 取首项）；
 * - `formatTaskDateTime` / `formatTaskDuration` / `formatTaskDownloads` 口径；
 * - `TaskDynamicForm`：`when` 条件显隐、secret 已存密钥显示「已加密保存」且不回显明文、
 *   group=advanced 折叠、footer/inline 按钮渲染。
 */
import { describe, expect, it, vi } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from 'i18next';
import {
  defaultValuesForPlugin,
  type TaskPlugin,
} from '../../../types/task-plugins';
import {
  formatTaskBytes,
  formatTaskDateTime,
  formatTaskDownloads,
  formatTaskDuration,
  runTriggerLabel,
  taskStatusLabel,
} from './task-shared';
import TaskDynamicForm from './TaskDynamicForm';

// 测试用 i18n：key 即中文原文，t 直接回显 key 并做简单插值
const testI18n = i18n.createInstance();
void testI18n.init({
  lng: 'zh',
  fallbackLng: 'zh',
  resources: { zh: { translation: {} } },
  interpolation: { escapeValue: false },
});

function makePlugin(overrides: Partial<TaskPlugin> = {}): TaskPlugin {
  return {
    id: 'demo',
    name: '示例插件',
    description: '',
    version: '1.0.0',
    source: 'local',
    signed: false,
    enabled: true,
    icon: '',
    defaultCron: '0 9 * * *',
    defaultTimezone: 'Asia/Shanghai',
    defaultTimeout: 60,
    domains: [],
    declaresNotify: false,
    notifyAllowed: true,
    fields: [],
    actions: [],
    statusFields: [],
    scriptBody: '',
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

function renderForm(node: React.ReactElement): ReturnType<typeof render> {
  return render(<I18nextProvider i18n={testI18n}>{node}</I18nextProvider>);
}

describe('defaultValuesForPlugin', () => {
  it('按控件类型生成默认值', () => {
    const plugin = makePlugin({
      fields: [
        { key: 'a', label: 'A', type: 'text' },
        { key: 'b', label: 'B', type: 'switch' },
        { key: 'c', label: 'C', type: 'multiselect', options: [{ value: 'x', label: 'X' }] },
        {
          key: 'd',
          label: 'D',
          type: 'segmented',
          options: [
            { value: 'one', label: '一' },
            { value: 'two', label: '二' },
          ],
        },
        { key: 'e', label: 'E', type: 'number', defaultValue: 5 },
      ],
    });
    expect(defaultValuesForPlugin(plugin)).toEqual({
      b: false,
      c: [],
      d: 'one',
      e: 5,
    });
  });
});

describe('task-shared 格式化', () => {
  it('时间戳毫秒/秒都能解析，空值为 —', () => {
    expect(formatTaskDateTime(null)).toBe('—');
    expect(formatTaskDateTime(0)).toBe('—');
    const ms = Date.UTC(2026, 0, 2, 3, 4, 5);
    expect(formatTaskDateTime(ms)).not.toBe('—');
    // 秒级时间戳（小于 1e11）自动 ×1000，不会落成 1970
    expect(formatTaskDateTime(Math.floor(ms / 1000))).toBe(formatTaskDateTime(ms));
  });

  it('耗时与下载量口径', () => {
    expect(formatTaskDuration(850)).toBe('850ms');
    expect(formatTaskDuration(1200)).toBe('1.2s');
    expect(formatTaskDuration(null)).toBe('');
    expect(formatTaskDownloads(0)).toBe('');
    expect(formatTaskDownloads(1234)).toBe('1.2k');
    expect(formatTaskDownloads(15000)).toBe('1.5万');
    expect(formatTaskBytes(2048)).toBe('2 KB');
  });

  it('状态与触发类型文案 key', () => {
    expect(taskStatusLabel('running')).toBe('运行中');
    expect(taskStatusLabel(null)).toBe('尚未运行');
    expect(runTriggerLabel('schedule', '')).toBe('定时触发');
    expect(runTriggerLabel('action', '登录')).toBe('登录');
  });
});

describe('TaskDynamicForm', () => {
  it('when 条件显隐：sms 模式下隐藏密码、显示验证码', () => {
    const plugin = makePlugin({
      fields: [
        {
          key: 'loginMode',
          label: '登录方式',
          type: 'segmented',
          options: [
            { value: 'password', label: '密码' },
            { value: 'sms', label: '短信' },
          ],
        },
        {
          key: 'password',
          label: '登录密码',
          type: 'password',
          secret: true,
          when: { key: 'loginMode', equals: 'password' },
        },
        {
          key: 'smsCode',
          label: '短信验证码',
          type: 'text',
          when: { key: 'loginMode', equals: 'sms' },
        },
      ],
    });
    const { container } = renderForm(
      <TaskDynamicForm plugin={plugin} values={{ loginMode: 'sms' }} onChange={() => {}} />,
    );
    const text = container.textContent || '';
    expect(text).toContain('短信验证码');
    expect(text).not.toContain('登录密码');
    cleanup();
  });

  it('secret 已存密钥：显示「已加密保存」，不回显明文，可清空', () => {
    const onChange = vi.fn();
    const onClearSecret = vi.fn();
    const plugin = makePlugin({
      fields: [{ key: 'password', label: '登录密码', type: 'password', secret: true }],
    });
    const { container } = renderForm(
      <TaskDynamicForm
        plugin={plugin}
        values={{ password: '' }}
        savedSecrets={{ password: true }}
        onChange={onChange}
        onClearSecret={onClearSecret}
      />,
    );
    expect(container.textContent).toContain('已加密保存');
    const input = container.querySelector('input[type="password"]') as HTMLInputElement;
    expect(input.value).toBe('');
    const clearBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === '清空',
    );
    expect(clearBtn).toBeTruthy();
    if (clearBtn) fireEvent.click(clearBtn);
    expect(onClearSecret).toHaveBeenCalledWith('password');
    cleanup();
  });

  it('group=advanced 折叠，默认不渲染高级字段', () => {
    const plugin = makePlugin({
      fields: [
        { key: 'basic', label: '基础字段', type: 'text' },
        { key: 'adv', label: '高级字段', type: 'text', group: 'advanced' },
      ],
    });
    const { container } = renderForm(
      <TaskDynamicForm plugin={plugin} values={{}} onChange={() => {}} />,
    );
    expect(container.textContent).toContain('基础字段');
    expect(container.textContent).not.toContain('高级字段');
    // 折叠触发按钮存在
    const trigger = container.querySelector('.tpf-advanced-trigger') as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    fireEvent.click(trigger);
    expect(container.textContent).toContain('高级字段');
    cleanup();
  });

  it('footer / inline 按钮渲染并触发 onTriggerAction', () => {
    const onTriggerAction = vi.fn();
    const plugin = makePlugin({
      fields: [{ key: 'smsCode', label: '验证码', type: 'text' }],
      actions: [
        { id: 'send', label: '发送验证码', placement: 'inline', attachToField: 'smsCode' },
        { id: 'login', label: '测试登录', variant: 'default', placement: 'footer' },
      ],
    });
    const { container } = renderForm(
      <TaskDynamicForm
        plugin={plugin}
        values={{}}
        onChange={() => {}}
        onTriggerAction={onTriggerAction}
      />,
    );
    const buttons = Array.from(container.querySelectorAll('button')).map((b) => b.textContent);
    expect(buttons).toContain('发送验证码');
    expect(buttons).toContain('测试登录');
    const loginBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === '测试登录',
    ) as HTMLButtonElement;
    fireEvent.click(loginBtn);
    expect(onTriggerAction).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'login' }),
    );
    cleanup();
  });
});
