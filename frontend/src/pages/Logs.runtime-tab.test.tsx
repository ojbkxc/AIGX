/**
 * /logs 「运行日志」Tab 接线：管理员点进该 Tab 后由 RuntimeLogsPanel 取数，
 * 请求日志列表不再重复拉取；URL 写回 tab=runtime。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import Logs from './Logs';
import { ToastProvider } from '../components/Toast';
import { api } from '../api';
import { i18nReady } from '../i18n';
import { AUTH } from '../lib/storage-keys';

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem(AUTH.ROLE, 'admin');
  await i18nReady;
  await i18n.changeLanguage('zh');
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

import { writeLogLink } from '../lib/log-filter-link';

describe('writeLogLink 支持 runtime Tab', () => {
  it('tab=runtime 写入 URL，切回 requests 清空', () => {
    const f = { range: 'all', status: '', start: '', end: '' };
    expect(writeLogLink(f, { tab: 'runtime', view: 'table', page: 1 }).get('tab')).toBe('runtime');
    expect(writeLogLink(f, { tab: 'requests', view: 'table', page: 1 }).has('tab')).toBe(false);
  });
});

describe('Logs 运行日志 Tab', () => {
  it('管理员可切到运行日志 Tab，展示后端运行日志且不重复拉请求日志', async () => {
    vi.spyOn(api, 'getScheduledTasks').mockResolvedValue({ success: true, data: { tasks: [] } });
    const listRequestLogs = vi.spyOn(api, 'listRequestLogs').mockResolvedValue({
      success: true, total: 1, data: [{ id: 'r1', model: 'm-1', status_code: 200, outcome: 'ok' }],
    } as never);
    const listRuntimeLogs = vi.spyOn(api, 'listRuntimeLogs').mockResolvedValue({
      success: true,
      data: {
        entries: [{ id: 9, ts: 1_700_000_000_000, level: 'error', category: 'aigx::rt', message: 'rt-error-entry' }],
        maxEntries: 500,
        latestId: 9,
      },
    } as never);

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter><ToastProvider><Logs /></ToastProvider></MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByText('m-1');
    fireEvent.click(screen.getByRole('button', { name: '运行日志' }));
    await screen.findByText('rt-error-entry');
    expect(listRuntimeLogs).toHaveBeenCalled();
    // 切走后不再因为 Tab 变化重拉请求日志（请求日志仍只有首屏那几次）
    expect(listRequestLogs.mock.calls.length).toBeLessThanOrEqual(2);
  });
});
