/**
 * UsageSchedulePanel（余额查询调度）回归。
 *
 * 契约对齐云端 beta：GET/PUT /api/usage-schedule，扁平 camelCase 11 字段、
 * 无 envelope；PUT 返回合并后的完整对象。覆盖：
 *   ① GET 后按契约缺省值回填表单；
 *   ② 总开关关闭时，对应数值输入禁用置灰；
 *   ③ 保存 PUT 携带完整 11 字段并回填响应；
 *   ④ 数值越界在前端拦截（不发 PUT）；
 *   ⑤ 禁用账号策略非 throttle 时最小间隔输入禁用。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import i18n from 'i18next';
import UsageSchedulePanel from './UsageSchedulePanel';
import {
  USAGE_SCHEDULE_DEFAULTS,
  type UsageScheduleSettings,
} from '../api/endpoints/usageSchedule';
import { i18nReady } from '../i18n';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

let serverState: UsageScheduleSettings;
let fetchMock: ReturnType<typeof vi.fn>;

function numberInput(label: string): HTMLInputElement {
  return screen.getByLabelText(label) as HTMLInputElement;
}

beforeEach(async () => {
  localStorage.setItem('i18n_lang', 'zh');
  // 等模块级 i18nReady（按 navigator= en 初始化）走完再切 zh，
  // 否则并行跑多个测试文件时它的异步 changeLanguage('en') 会在用例中途把语言切回英文。
  await i18nReady;
  await i18n.changeLanguage('zh');
  serverState = { ...USAGE_SCHEDULE_DEFAULTS };
  fetchMock = vi.fn();
  fetchMock.mockImplementation(async (url: string, options: RequestInit = {}) => {
    if (url.endsWith('/api/usage-schedule')) {
      if ((options.method ?? 'GET') === 'PUT') {
        const patch = JSON.parse(String(options.body ?? '{}')) as Partial<UsageScheduleSettings>;
        serverState = { ...serverState, ...patch };
        return jsonResponse(serverState);
      }
      return jsonResponse(serverState);
    }
    throw new Error(`unexpected fetch: ${options.method ?? 'GET'} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('UsageSchedulePanel（余额查询调度）', () => {
  it('GET 后按契约缺省值回填表单', async () => {
    render(<UsageSchedulePanel />);
    await waitFor(() => expect(numberInput('活跃窗口（分钟）')).toBeTruthy());
    expect(numberInput('活跃窗口（分钟）').value).toBe('10');
    expect(numberInput('活跃补查间隔（秒）').value).toBe('60');
    expect(numberInput('落账缓冲（秒）').value).toBe('10');
    expect(numberInput('空闲账号最小间隔（分钟）').value).toBe('10');
    expect(numberInput('共享出口空闲间隔（分钟）').value).toBe('15');
    expect(numberInput('禁用账号最小间隔（分钟）').value).toBe('20');
    expect(numberInput('同出口错峰间隔（秒）').value).toBe('10');
    expect((screen.getByRole('switch', { name: '活跃补查' }) as HTMLButtonElement).getAttribute('aria-checked')).toBe('true');
  });

  it('关闭活跃补查开关：对应数值输入禁用置灰', async () => {
    render(<UsageSchedulePanel />);
    await waitFor(() => expect(numberInput('活跃窗口（分钟）')).toBeTruthy());
    fireEvent.click(screen.getByRole('switch', { name: '活跃补查' }));
    expect(numberInput('活跃窗口（分钟）').disabled).toBe(true);
    expect(numberInput('活跃补查间隔（秒）').disabled).toBe(true);
    expect(numberInput('落账缓冲（秒）').disabled).toBe(true);
    // 其它分组的输入不受影响
    expect(numberInput('空闲账号最小间隔（分钟）').disabled).toBe(false);
  });

  it('保存 PUT 携带完整 11 字段并回填响应', async () => {
    render(<UsageSchedulePanel />);
    await waitFor(() => expect(numberInput('活跃窗口（分钟）')).toBeTruthy());
    fireEvent.change(numberInput('活跃窗口（分钟）'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
    await waitFor(() => {
      const put = fetchMock.mock.calls.find(
        (c) => (c[1] as RequestInit | undefined)?.method === 'PUT',
      );
      expect(put).toBeTruthy();
    });
    const put = fetchMock.mock.calls.find(
      (c) => (c[1] as RequestInit | undefined)?.method === 'PUT',
    )!;
    const body = JSON.parse(String((put[1] as RequestInit).body)) as Record<string, unknown>;
    // 11 个契约字段齐全
    const keys = [
      'activeRecheckEnabled', 'activeWindowMinutes', 'activeRecheckSeconds', 'activeSettleSeconds',
      'idleThrottleEnabled', 'idleMinIntervalMinutes', 'sharedEgressIdleMinMinutes',
      'disabledMode', 'disabledMinIntervalMinutes', 'sharedEgressStaggerEnabled',
      'sharedEgressStaggerSeconds',
    ];
    for (const k of keys) expect(body).toHaveProperty(k);
    expect(body.activeWindowMinutes).toBe(20);
    expect(body.disabledMode).toBe('throttle');
    // 响应回填（新值仍显示）
    await waitFor(() => expect(numberInput('活跃窗口（分钟）').value).toBe('20'));
  });

  it('数值越界在前端拦截（不发 PUT）', async () => {
    render(<UsageSchedulePanel />);
    await waitFor(() => expect(numberInput('活跃窗口（分钟）')).toBeTruthy());
    fireEvent.change(numberInput('活跃窗口（分钟）'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
    await waitFor(() => {
      expect(screen.getByText('活跃窗口（分钟）需在 1~1440 之间')).toBeTruthy();
    });
    const put = fetchMock.mock.calls.find(
      (c) => (c[1] as RequestInit | undefined)?.method === 'PUT',
    );
    expect(put).toBeUndefined();
  });

  it('禁用账号策略为 skip / followAccount 时最小间隔输入禁用', async () => {
    render(<UsageSchedulePanel />);
    await waitFor(() => expect(numberInput('禁用账号最小间隔（分钟）')).toBeTruthy());
    const select = screen.getByLabelText('禁用账号策略') as HTMLSelectElement;
    expect(numberInput('禁用账号最小间隔（分钟）').disabled).toBe(false);
    fireEvent.change(select, { target: { value: 'skip' } });
    expect(numberInput('禁用账号最小间隔（分钟）').disabled).toBe(true);
    fireEvent.change(select, { target: { value: 'throttle' } });
    expect(numberInput('禁用账号最小间隔（分钟）').disabled).toBe(false);
  });
});
