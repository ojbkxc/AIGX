import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import CustomerDashboard from './CustomerDashboard';

const mocks = vi.hoisted(() => ({ getMe: vi.fn(), overview: vi.fn(), trend: vi.fn(), keyList: vi.fn() }));
vi.mock('../../api', () => ({ api: {
  getMe: mocks.getMe, getReportOverview: mocks.overview, getReportDailyTrend: mocks.trend, listTokens: mocks.keyList,
} }));
vi.mock('../../api/auth-session', () => ({ getToken: () => 'fixture-user-token' }));
vi.mock('../../lib/quotaRate', () => ({ useQuotaRate: () => ({ rate: null }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh' } }) }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

function mount() {
  const client = new QueryClient();
  return render(<QueryClientProvider client={client}><MemoryRouter><CustomerDashboard /></MemoryRouter></QueryClientProvider>);
}

it('uses verified available balance instead of deriving wallet balance from counters, and shows personal usage', async () => {
  mocks.getMe.mockResolvedValue({ success: true, data: { id: 'u1', quota: 500, used_quota: 200, remaining: 42 } });
  mocks.overview.mockResolvedValue({ success: true, data: { total_requests: 9, input_tokens: 143, output_tokens: 57, total_cost: 12 } });
  mocks.keyList.mockResolvedValue({ success: true, data: [] });
  mount();
  const wallet = screen.getByRole('region', { name: '可用额度' });
  expect(await within(wallet).findByText('42')).toBeTruthy();
  expect(within(wallet).queryByText('300')).toBeNull();
  expect(within(wallet).getByRole('link', { name: '钱包充值' }).getAttribute('href')).toBe('/wallet');
  const usage = screen.getByRole('region', { name: '我的用量' });
  for (const value of ['9', '12', '200']) expect(await within(usage).findByText(value)).toBeTruthy();
  expect(mocks.overview).toHaveBeenCalledWith({ days: 7 });
  expect(mocks.trend).not.toHaveBeenCalled();
  expect(screen.queryByText('供应商健康状态')).toBeNull();
  expect(screen.queryByText('报表设置')).toBeNull();
});

it('does not disguise failed or absent metrics as zero', async () => {
  mocks.getMe.mockResolvedValue({ success: false });
  mocks.overview.mockResolvedValue({ success: true, data: { total_requests: 0 } });
  mount();
  expect((await within(screen.getByRole('region', { name: '可用额度' })).findByRole('alert')).textContent).toContain('配额信息读取失败');
  const usage = screen.getByRole('region', { name: '我的用量' });
  expect(await within(usage).findByText('0', { exact: true })).toBeTruthy();
  expect(within(usage).getAllByText('—')).toHaveLength(2);
  expect(mocks.keyList).not.toHaveBeenCalled();
});

it('shows an exact wallet balance beside large units without abbreviating tokens or requests', async () => {
  mocks.getMe.mockResolvedValue({ success: true, data: { id: 'u1', quota: 400000000, remaining: 234567890 } });
  mocks.overview.mockResolvedValue({ success: true, data: {
    total_requests: 1000, input_tokens: 1000000, output_tokens: 4, total_cost: 1200000,
  } });
  mocks.keyList.mockResolvedValue({ success: true, data: [] });
  mount();
  const wallet = screen.getByRole('region', { name: '可用额度' });
  expect(await within(wallet).findByText('2.34亿')).toBeTruthy();
  expect(within(wallet).getByText('(234,567,890 额度)')).toBeTruthy();
  const usage = screen.getByRole('region', { name: '我的用量' });
  for (const value of ['1,000', '1.2百万', '1,000,004']) expect(await within(usage).findByText(value)).toBeTruthy();
});
