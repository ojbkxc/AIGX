import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import CustomerDashboard from './CustomerDashboard';

const mocks = vi.hoisted(() => ({ getMe: vi.fn(), overview: vi.fn(), trend: vi.fn(), keyList: vi.fn(),
  subscriptions: vi.fn(), getModels: vi.fn() }));
vi.mock('../../api', () => ({ api: {
  getMe: mocks.getMe, getReportOverview: mocks.overview, getReportDailyTrend: mocks.trend, listTokens: mocks.keyList,
  subscriptionSelf: mocks.subscriptions, getReportModels: mocks.getModels,
} }));
vi.mock('../../api/auth-session', () => ({ getToken: () => 'fixture-user-token' }));
vi.mock('../../lib/quotaRate', () => ({ useQuotaRate: () => ({ rate: null }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh' } }) }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

function mount(setup?: () => void) {
  mocks.subscriptions.mockResolvedValue({ success: true, data: [] });
  setup?.();
  const client = new QueryClient();
  return render(<QueryClientProvider client={client}><MemoryRouter><CustomerDashboard /></MemoryRouter></QueryClientProvider>);
}

it('uses verified available balance instead of deriving wallet balance from counters, and shows personal usage', async () => {
  mocks.getMe.mockResolvedValue({ success: true, data: { id: 'u1', quota: 500, used_quota: 200, remaining: 42, wallet_balance: { available_quota: '42', reserved_quota: '258' } } });
  mocks.overview.mockResolvedValue({ success: true, data: { total_requests: 9, input_tokens: 143, output_tokens: 57, total_cost: 12 } });
  mocks.keyList.mockResolvedValue({ success: true, data: [] });
  mount();
  const wallet = screen.getByRole('region', { name: '钱包可用额度' });
  expect(await within(wallet).findByText('42')).toBeTruthy();
  expect(within(wallet).queryByText('300')).toBeNull();
  expect(within(wallet).getByText('258 额度')).toBeTruthy();
  expect(within(wallet).getByText('不含套餐额度，已扣除在途预留。')).toBeTruthy();
  expect(within(wallet).getByRole('link', { name: '钱包充值' }).getAttribute('href')).toBe('/wallet?tab=topup');
  const usage = screen.getByRole('region', { name: '我的用量' });
  for (const value of ['9', '12', '200']) expect(await within(usage).findByText(value)).toBeTruthy();
  expect(mocks.overview).toHaveBeenCalledWith({ days: 1 });
  expect(mocks.getModels).not.toHaveBeenCalled();
  expect(mocks.trend).not.toHaveBeenCalled();
  expect(screen.queryByText('供应商健康状态')).toBeNull();
  expect(screen.queryByText('报表设置')).toBeNull();
});

it('does not disguise failed or absent metrics as zero', async () => {
  mocks.getMe.mockResolvedValue({ success: false });
  mocks.overview.mockResolvedValue({ success: true, data: { total_requests: 0 } });
  mount();
  expect((await within(screen.getByRole('region', { name: '钱包可用额度' })).findByRole('alert')).textContent).toContain('配额信息读取失败');
  const usage = screen.getByRole('region', { name: '我的用量' });
  expect(await within(usage).findByText('0', { exact: true })).toBeTruthy();
  expect(within(usage).getAllByText('—')).toHaveLength(2);
  expect(mocks.keyList).not.toHaveBeenCalled();
  const workflow = within(screen.getByRole('navigation', { name: '接入与用量' }));
  expect(workflow.getByRole('link', { name: '快速接入' }).getAttribute('href')).toBe('/keys');
  expect(workflow.getByRole('link', { name: '模型价格' }).getAttribute('href')).toBe('/pricing');
  expect(workflow.getByRole('link', { name: '用量日志' }).getAttribute('href')).toBe('/logs');

});

it('shows an exact wallet balance beside large units while exposing both the compact and exact token count', async () => {
  mocks.getMe.mockResolvedValue({ success: true, data: { id: 'u1', quota: 400000000, remaining: 234567890 } });
  mocks.overview.mockResolvedValue({ success: true, data: {
    total_requests: 1000, input_tokens: 1000000, output_tokens: 4, total_cost: 1200000,
  } });
  mocks.keyList.mockResolvedValue({ success: true, data: [] });
  mount();
  const wallet = screen.getByRole('region', { name: '钱包可用额度' });
  expect(await within(wallet).findByText('2.34亿')).toBeTruthy();
  expect(within(wallet).getByText('(234,567,890 额度)')).toBeTruthy();
  const usage = screen.getByRole('region', { name: '我的用量' });
  for (const value of ['1,000', '1.2百万', '1百万', '1,000,004']) expect(await within(usage).findByText(value)).toBeTruthy();
});

it('shows owned active subscription separately from the wallet, and omits expired and foreign plans', async () => {
  const now = Math.floor(Date.now() / 1000);
  const active = { id: 'p1', user_id: 'u1', plan_name: '月度套餐', status: 'active',
    amount_total: 1000, amount_used: 250, start_time: now - 60, end_time: now + 3600, next_reset_time: 0 };
  mocks.getMe.mockResolvedValue({ success: true, data: { id: 'u1', remaining: 42 } });
  mocks.overview.mockResolvedValue({ success: true, data: { total_requests: 0 } });
  mocks.keyList.mockResolvedValue({ success: true, data: [] });
  mount(() => mocks.subscriptions.mockResolvedValue({ success: true, data: [
    active,
    { ...active, id: 'p2', plan_name: '过期套餐', end_time: now },
    { ...active, id: 'p3', plan_name: '其他账号套餐', user_id: 'another' },
    { ...active, id: 'p4', plan_name: '刚到重置时间的套餐', next_reset_time: now - 1 },
  ] }));
  const plans = screen.getByRole('region', { name: '我的订阅' });
  expect(await within(plans).findByText('月度套餐')).toBeTruthy();
  expect(within(plans).getByText('750 额度')).toBeTruthy();
  expect(within(plans).getByText(/待确认/)).toBeTruthy();
  expect(within(plans).queryByText('42')).toBeNull();
  expect(within(plans).queryByText('其他账号套餐')).toBeNull();
  expect(within(plans).queryByText('过期套餐')).toBeNull();
  expect(within(plans).getByRole('link', { name: '查看全部订阅' }).getAttribute('href')).toBe('/wallet?tab=subscriptions');
  expect(screen.getByText(/\/v1$/)).toBeTruthy();
});

it('does not represent a failed subscription read as an empty list', async () => {
  mocks.getMe.mockResolvedValue({ success: true, data: { id: 'u1' } });
  mocks.overview.mockResolvedValue({ success: true, data: { total_requests: 0 } });
  mocks.keyList.mockResolvedValue({ success: true, data: [] });
  mount(() => mocks.subscriptions.mockResolvedValue({ success: false }));
  const plans = screen.getByRole('region', { name: '我的订阅' });
  expect((await within(plans).findByRole('alert')).textContent).toContain('订阅信息暂不可用');
  expect(within(plans).queryByText('暂无生效套餐')).toBeNull();
});

it('uses the exact wire decimal instead of a rounded legacy JSON number', async () => {
  mocks.getMe.mockResolvedValue({ success: true, data: {
    id: 'u1', remaining: 9_007_199_254_740_992,
    wallet_balance: { available_quota: '9007199254740993', reserved_quota: '0' },
  } });
  mocks.overview.mockResolvedValue({ success: true, data: { total_requests: 0 } });
  mocks.keyList.mockResolvedValue({ success: true, data: [] });
  mount();
  const wallet = screen.getByRole('region', { name: '钱包可用额度' });
  expect(await within(wallet).findByText('(9,007,199,254,740,993 额度)')).toBeTruthy();
  expect(within(wallet).queryByText(/9,007,199,254,740,992/)).toBeNull();
  expect(within(wallet).queryByText('在途预留额度')).toBeNull();
});

it('opens all usage logs explicitly without guessing report boundaries across range changes', async () => {
  mocks.getMe.mockResolvedValue({ success: true, data: { id: 'u1', remaining: 42 } });
  mocks.keyList.mockResolvedValue({ success: true, data: [] });
  mocks.overview.mockImplementation(async (window: { days?: number }) => {
    if (window.days === 1) return { success: true, data: { total_requests: 9 } };
    // The next report is still loading and supplies no timezone or resolved bounds.
    return new Promise(() => {});
  });
  mount();
  const usage = within(screen.getByRole('region', { name: '我的用量' }));
  const allLogs = () => usage.getByRole('link', { name: '查看全部用量日志' }).getAttribute('href');
  expect(await usage.findByText('9')).toBeTruthy();
  expect(allLogs()).toBe('/logs?range=all');
  fireEvent.click(usage.getByRole('tab', { name: '近 7 日' }));
  await waitFor(() => expect(mocks.overview).toHaveBeenCalledWith({ days: 7 }));
  expect(usage.getByRole('status').textContent).toContain('正在读取用量');
  expect(allLogs()).toBe('/logs?range=all');
  fireEvent.click(usage.getByRole('tab', { name: '自定义' }));
  fireEvent.change(await usage.findByLabelText('开始日期'), { target: { value: '2025-12-30' } });
  fireEvent.change(usage.getByLabelText('结束日期'), { target: { value: '2026-01-02' } });
  await waitFor(() => expect(mocks.overview).toHaveBeenCalledWith({ start: '2025-12-30', end: '2026-01-02' }));
  expect(allLogs()).toBe('/logs?range=all');
});

it.each([true, false])('only offers the selected period if both server endpoints match local log boundaries (matching=%s)', async (matching) => {
  const start = '2026-01-01';
  const end = '2026-01-03';
  const startUnix = new Date(start + 'T00:00').getTime() / 1000;
  const endUnix = new Date('2026-01-04T00:00').getTime() / 1000 - 1;
  mocks.getMe.mockResolvedValue({ success: true, data: { id: 'u1', remaining: 42 } });
  mocks.keyList.mockResolvedValue({ success: true, data: [] });
  mocks.overview.mockResolvedValue({
    success: true,
    data: { total_requests: 9, effective_window: {
      start_date: start, end_date: end, start_unix: startUnix, end_unix: endUnix + (matching ? 0 : 1),
    } },
  });
  mount();
  const usage = within(screen.getByRole('region', { name: '我的用量' }));
  expect(await usage.findByText('9')).toBeTruthy();
  const link = usage.getByRole('link', { name: matching ? '查看该时段的用量日志' : '查看全部用量日志' });
  expect(link.getAttribute('href')).toBe(matching ? '/logs?start=2026-01-01&end=2026-01-03' : '/logs?range=all');
});
