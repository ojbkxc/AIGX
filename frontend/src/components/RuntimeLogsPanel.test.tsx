/**
 * 运行日志面板（A2A logs-panel 对齐）：
 *  - 数据全部来自 `GET /api/logs/runtime`（mock 的 api.listRuntimeLogs）；
 *  - 分组折叠、视图分段、级别/关键词筛选；
 *  - 详情弹窗两档（事件详情/原始记录）；
 *  - 清空调用 `POST /api/logs/runtime/clear`，导出走 /api/logs/runtime/export。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import { RuntimeLogsPanel, buildRuntimeLogFilterQuery, hasActiveRuntimeLogFilter } from './RuntimeLogsPanel';
import { ToastProvider } from './Toast';
import { api } from '../api';
import { i18nReady } from '../i18n';

beforeEach(async () => {
  localStorage.clear();
  await i18nReady;
  await i18n.changeLanguage('zh');
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function entry(over: Partial<{ id: number; ts: number; level: string; category: string; message: string }> = {}) {
  return {
    id: 1,
    ts: 1_700_000_000_000,
    level: 'info',
    category: 'aigx::api',
    message: 'ok',
    data: undefined,
    ...over,
  };
}

function renderPanel(over: Record<string, unknown> = {}) {
  const listRuntimeLogs = vi.spyOn(api, 'listRuntimeLogs').mockResolvedValue({
    success: true,
    data: {
      entries: [
        entry({ id: 3, level: 'error', message: 'boom' }),
        entry({ id: 2, level: 'warn', message: 'slow' }),
        entry({ id: 1, level: 'info', message: 'ok' }),
        entry({ id: 4, level: 'debug', message: 'trace-me' }),
      ],
      maxEntries: 500,
      latestId: 4,
    },
    ...over,
  } as never);
  render(<MemoryRouter><ToastProvider><RuntimeLogsPanel /></ToastProvider></MemoryRouter>);
  return listRuntimeLogs;
}describe('RuntimeLogsPanel', () => {
  it('首屏加载运行日志并渲染分组行', async () => {
    renderPanel();
    await screen.findByText('boom');
    expect(screen.getByText('slow')).toBeTruthy();
    expect(screen.getByText('ok')).toBeTruthy();
  });

  it('重要事件视图隐藏 debug 条目', async () => {
    renderPanel();
    await screen.findByText('boom');
    // 默认视图是「重要事件」，debug 的 trace-me 不应出现
    expect(screen.queryByText('trace-me')).toBeNull();
  });

  it('切到调试详情后显示 debug 条目', async () => {
    renderPanel();
    await screen.findByText('boom');
    fireEvent.click(screen.getByRole('tab', { name: '调试详情' }));
    await screen.findByText('trace-me');
  });

  it('级别筛选「仅错误」只留 error 条目', async () => {
    renderPanel();
    await screen.findByText('boom');
    fireEvent.click(screen.getByRole('button', { name: '仅错误' }));
    await waitFor(() => expect(screen.queryByText('slow')).toBeNull());
    expect(screen.getByText('boom')).toBeTruthy();
  });

  it('关键词筛选按消息过滤', async () => {
    renderPanel();
    await screen.findByText('boom');
    fireEvent.change(screen.getByRole('textbox', { name: /搜索运行日志/ }), { target: { value: 'slow' } });
    await waitFor(() => {
      expect(screen.getByText('slow')).toBeTruthy();
      expect(screen.queryByText('boom')).toBeNull();
    });
  });

  it('错误计数徽标显示错误条数', async () => {
    renderPanel();
    await screen.findByText('boom');
    expect(screen.getByText(/错误 1/)).toBeTruthy();
  });

  it('点行打开详情弹窗，切到原始记录档显示 JSON', async () => {
    renderPanel();
    await screen.findByText('boom');
    fireEvent.click(screen.getByText('boom').closest('.event-log-row')!);
    await screen.findByText(/运行日志详情/);
    fireEvent.click(screen.getByRole('tab', { name: '原始记录' }));
    await screen.findByText(/"id": 3/);
  });

  it('清空调用 clearRuntimeLogs 并提示条数（默认重要事件视图带筛选参数）', async () => {
    const clear = vi.spyOn(api, 'clearRuntimeLogs').mockResolvedValue({ success: true, data: { removed: 3 } } as never);
    renderPanel();
    await screen.findByText('boom');
    fireEvent.click(screen.getByRole('button', { name: '清空' }));
    await waitFor(() => expect(clear).toHaveBeenCalledWith(expect.objectContaining({
      view: 'important',
      until_id: 4,
      all: undefined,
    })));
    await screen.findByText(/已清空 3/);
  });

  it('按级别筛选清空只传筛选参数，不附带全清标志 all=1', async () => {
    const clear = vi.spyOn(api, 'clearRuntimeLogs').mockResolvedValue({ success: true, data: { removed: 1 } } as never);
    renderPanel();
    await screen.findByText('boom');
    fireEvent.click(screen.getByRole('button', { name: '仅错误' }));
    await waitFor(() => expect(screen.queryByText('slow')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '清空' }));
    await waitFor(() => expect(clear).toHaveBeenCalledWith(expect.objectContaining({
      view: 'important',
      level: 'error',
      all: undefined,
    })));
  });

  it('全部事件视图且无筛选时全清显式传 all=1', async () => {
    const clear = vi.spyOn(api, 'clearRuntimeLogs').mockResolvedValue({ success: true, data: { removed: 4 } } as never);
    renderPanel();
    await screen.findByText('boom');
    fireEvent.click(screen.getByRole('tab', { name: '全部事件' }));
    fireEvent.click(screen.getByRole('button', { name: '清空' }));
    await waitFor(() => expect(clear).toHaveBeenCalledWith(expect.objectContaining({
      view: 'all',
      level: undefined,
      all: '1',
    })));
  });

  it('导出携带当前视图/级别/关键词筛选与水位参数', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"id":3}\n', { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } }),
    );
    const createUrl = vi.fn(() => 'blob:mock-url');
    const revokeUrl = vi.fn();
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = createUrl;
    URL.revokeObjectURL = revokeUrl;
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    try {
      renderPanel();
      await screen.findByText('boom');
      fireEvent.click(screen.getByRole('button', { name: '仅错误' }));
      fireEvent.change(screen.getByRole('textbox', { name: /搜索运行日志/ }), { target: { value: ' boom ' } });
      fireEvent.click(screen.getByRole('button', { name: '导出 JSONL' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      await waitFor(() => expect(createUrl).toHaveBeenCalled());
      const url = String(fetchMock.mock.calls[0][0]);
      expect(url).toContain('/api/logs/runtime/export?');
      const query = new URLSearchParams(url.split('?')[1]);
      expect(query.get('view')).toBe('important');
      expect(query.get('level')).toBe('error');
      expect(query.get('keyword')).toBe('boom');
      expect(query.get('until_id')).toBe('4');
      expect(clickSpy).toHaveBeenCalled();
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });

  it('加载失败显示错误态', async () => {
    renderPanel({ success: false, data: undefined, error: { message: '后端桥不可用' } });
    await screen.findByText(/后端桥不可用/);
  });
});

describe('运行日志筛选查询纯函数', () => {
  it('buildRuntimeLogFilterQuery 去空白并带水位，hasActiveRuntimeLogFilter 与视图/筛选一致', () => {
    const input = { view: 'all' as const, level: '', category: '  ', keyword: '  ', untilId: 12 };
    expect(buildRuntimeLogFilterQuery(input)).toEqual({
      view: 'all', level: undefined, category: undefined, keyword: undefined, until_id: 12,
    });
    expect(hasActiveRuntimeLogFilter(input)).toBe(false);
    expect(hasActiveRuntimeLogFilter({ ...input, level: 'warn' })).toBe(true);
    expect(hasActiveRuntimeLogFilter({ ...input, category: 'aigx' })).toBe(true);
    expect(hasActiveRuntimeLogFilter({ ...input, view: 'important' })).toBe(true);
  });
});
