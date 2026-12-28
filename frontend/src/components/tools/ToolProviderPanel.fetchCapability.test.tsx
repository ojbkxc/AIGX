import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      if (!vars) return key;
      return key.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k] ?? ''));
    },
    i18n: { language: 'zh' },
  }),
}));

vi.mock('../../api', () => ({
  api: {
    listToolProviders: vi.fn(),
    getToolProviderSelection: vi.fn(),
    testToolProvider: vi.fn(),
    saveToolProvider: vi.fn(),
    saveToolProviderSelection: vi.fn(),
  },
}));

import { api } from '../../api';
import ToolProviderPanel from './ToolProviderPanel';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const baseSelection = { search_providers: [], fetch_provider: 'tavily' };

describe('ToolProviderPanel account web-fetch capability (A2A v3.7.6)', () => {
  it('only offers 测试抓取 when backend explicitly declares supports_fetch=true, and calls operation=fetch', async () => {
    const rows = [
      {
        provider: 'wbfetch', display_name: 'WB Fetch', auth_type: 'account', supports_search: true,
        supports_fetch: true, max_fetch_urls: 5, configured: true, enabled: true,
        account_id: 'acc-1', account_name: '主账号', accounts: [{ id: 'acc-1', name: '主账号', enabled: true }],
      },
      {
        provider: 'wbsearch', display_name: 'WB Search Only', auth_type: 'account', supports_search: true,
        supports_fetch: false, configured: true, enabled: true,
        account_id: 'acc-2', account_name: '副账号', accounts: [{ id: 'acc-2', name: '副账号', enabled: true }],
      },
    ];
    vi.mocked(api.listToolProviders).mockResolvedValue({ data: rows } as never);
    vi.mocked(api.getToolProviderSelection).mockResolvedValue({ data: baseSelection } as never);
    vi.mocked(api.testToolProvider).mockResolvedValue({ data: { success: true, result_count: 2, duration_ms: 120 } } as never);

    render(<ToolProviderPanel />);
    expect(await screen.findByText('测试抓取')).toBeTruthy();
    // 只有声明了 supports_fetch=true 的行才有「测试抓取」
    expect(screen.getAllByRole('button', { name: '测试抓取' })).toHaveLength(1);
    expect(screen.getByText('仅搜索，不支持网页抓取')).toBeTruthy();
    expect(screen.getByText('单批最多抓取 5 个网址')).toBeTruthy();
    expect(screen.getByText(/是否支持网页抓取取决于对应插件的能力声明/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '测试抓取' }));
    await waitFor(() => expect(api.testToolProvider).toHaveBeenCalledTimes(1));
    expect(api.testToolProvider).toHaveBeenCalledWith('wbfetch', { operation: 'fetch' });
  });

  it('hides search test for fetch-only sources declared with supports_search=false', async () => {
    const rows = [
      {
        provider: 'fetchonly', display_name: 'FetchOnly', auth_type: 'account', supports_search: false,
        supports_fetch: true, configured: true, enabled: true,
        account_id: 'acc-1', account_name: '主账号', accounts: [{ id: 'acc-1', name: '主账号', enabled: true }],
      },
    ];
    vi.mocked(api.listToolProviders).mockResolvedValue({ data: rows } as never);
    vi.mocked(api.getToolProviderSelection).mockResolvedValue({ data: baseSelection } as never);

    render(<ToolProviderPanel />);
    expect(await screen.findByRole('button', { name: '测试抓取' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '测试' })).toBeNull();
    expect(screen.getByText('仅抓取')).toBeTruthy();
  });
});
