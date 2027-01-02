// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const listMock = vi.fn();
const runMock = vi.fn();

vi.mock('../../api/pluginPackTasks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/pluginPackTasks')>();
  return {
    ...actual,
    listPluginPackTasks: (...args: unknown[]) => listMock(...args),
    runPluginPackTask: (...args: unknown[]) => runMock(...args),
  };
});
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (value: string, opts?: Record<string, unknown>) => {
      if (!opts) return value;
      return Object.entries(opts).reduce((text, [key, item]) => text.replace(`{{${key}}}`, String(item)), value);
    },
  }),
}));

import PluginPackTasksSection from './PluginPackTasksSection';

function row(provider: string, id: string, label: string, extra: Record<string, unknown> = {}) {
  return {
    provider,
    providerLabel: provider,
    category: 'maintenance',
    providerLevel: false,
    task: { id, label, enabled: true, times: ['03:00'], intervalMs: null, utcOffsetMinutes: 480, checkin: false },
    settings: null,
    ...extra,
  };
}

afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe('PluginPackTasksSection', () => {
  it('renders nothing when the plugin declares no tasks', async () => {
    listMock.mockResolvedValue({ tasks: [], errors: [] });
    const { container } = render(<PluginPackTasksSection providerIds={['other']} />);
    await waitFor(() => expect(listMock).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });

  it('splits runtime environment actions from periodic maintenance tasks for the pack only', async () => {
    listMock.mockResolvedValue({
      tasks: [
        row('antigravity', 'check_cli', '检查 CLI', { providerLevel: true, task: { id: 'check_cli', label: '检查 CLI', enabled: true, times: [], intervalMs: null, utcOffsetMinutes: 480, checkin: false } }),
        row('antigravity', 'refresh', '刷新额度'),
        row('someone-else', 'other', '别的任务'),
      ],
      errors: [],
    });
    render(<PluginPackTasksSection providerIds={['antigravity']} />);
    expect(await screen.findByText('运行环境')).toBeTruthy();
    expect(screen.getByText('后台维护任务')).toBeTruthy();
    expect(screen.getByText('检查 CLI')).toBeTruthy();
    expect(screen.getByText('刷新额度')).toBeTruthy();
    expect(screen.queryByText('别的任务')).toBeNull();
    expect(screen.getByRole('button', { name: '检测状态' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '立即执行' })).toBeTruthy();
    expect(screen.getByText('每日 03:00（UTC+08:00）')).toBeTruthy();
  });

  it('runs a task and shows the real result or error', async () => {
    listMock.mockResolvedValue({
      tasks: [row('antigravity', 'refresh', '刷新额度', { task: { id: 'refresh', label: '刷新额度', enabled: true, times: [], intervalMs: 600000, utcOffsetMinutes: 480, checkin: false } })],
      errors: [],
    });
    runMock.mockResolvedValueOnce({ ok: true, result: { refreshed: 3 } });
    render(<PluginPackTasksSection providerIds={['antigravity']} />);
    fireEvent.click(await screen.findByRole('button', { name: '立即执行' }));
    expect(await screen.findByText('执行结果：{"refreshed":3}')).toBeTruthy();
    expect(runMock).toHaveBeenCalledWith('antigravity', 'refresh');
    expect(screen.getByText('每 10 分钟')).toBeTruthy();

    runMock.mockRejectedValueOnce(new Error('任务插件未就绪'));
    fireEvent.click(screen.getByRole('button', { name: '立即执行' }));
    expect(await screen.findByText('执行失败：任务插件未就绪')).toBeTruthy();
  });
});
