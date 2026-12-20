/**
 * Logs 工具栏交互（UI 第一批 A）：
 *  - 危险操作「清空全部」收进「更多操作」菜单，默认不在工具栏常驻；
 *  - 菜单可打开 / Esc 关闭，点击后照旧先取清空预览并弹确认框；
 *  - 移除中的「清除筛选」为弱化按钮（ghost + lg-clear-btn）；
 *  - 表格单元格带 data-log-col 钩子，供移动端隐藏低优先级列（详情抽屉仍给全量字段）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import Logs from './Logs';
import { ToastProvider } from '../components/Toast';
import { api } from '../api';
import { i18nReady } from '../i18n';
import { AUTH } from '../lib/storage-keys';
import { setQuotaPerYuan } from '../lib/quotaRate';

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem(AUTH.ROLE, 'admin');
  await i18nReady;
  await i18n.changeLanguage('zh');
  setQuotaPerYuan(1000);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

function renderLogs(): void {
  vi.spyOn(api, 'getScheduledTasks').mockResolvedValue({ success: true, data: { tasks: [] } });
  vi.spyOn(api, 'listRequestLogs').mockResolvedValue({ success: true, total: 1, data: [
    { id: 'row-1', model: 'm-1', status_code: 200, outcome: 'ok', cost: 10, latency_ms: 42,
      client_name: 'curl', input_tokens: 3, output_tokens: 5, attempts: 1 },
  ] });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter><ToastProvider><Logs /></ToastProvider></MemoryRouter>
  </QueryClientProvider>);
}

describe('Logs 更多操作菜单与工具栏', () => {
  it('清空全部默认收在更多操作菜单里，打开后才出现', async () => {
    renderLogs();
    await screen.findByText('m-1');
    expect(screen.queryByRole('button', { name: '清空全部' })).toBeNull();
    const more = screen.getByRole('button', { name: '更多操作' });
    expect(more.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(more);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    const menu = screen.getByRole('menu', { name: '更多操作' });
    expect(within(menu).getByRole('menuitem', { name: '清空全部' })).toBeTruthy();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: '更多操作' })).toBeNull();
  });

  it('菜单里的清空全部照旧先取预览并展示清空确认', async () => {
    const preview = vi.spyOn(api, 'clearPreview').mockResolvedValue({
      success: true, data: { days: 0, total_all: 3, would_remove: 3, oldest: 1_790_000_000, newest: 1_790_000_100 },
    });
    renderLogs();
    await screen.findByText('m-1');
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '清空全部' }));

    expect(await screen.findByText(/清空日志/)).toBeTruthy();
    expect(await screen.findByText(/将删除 3 条/)).toBeTruthy();
    expect(preview).toHaveBeenCalled();
  });

  it('清除筛选为弱化按钮，日志行单元格带移动端列钩子', async () => {
    renderLogs();
    await screen.findByText('m-1');
    const clear = screen.getByRole('button', { name: '清除筛选' });
    expect(clear.className).toContain('lg-clear-btn');
    const row = screen.getByText('m-1').closest('tr') as HTMLElement;
    for (const col of ['time', 'model', 'cost', 'latency', 'tokens', 'client', 'speed', 'retry', 'status']) {
      expect(row.querySelector(`[data-log-col="${col}"]`)).not.toBeNull();
    }
  });
});
