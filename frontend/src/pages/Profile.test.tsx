import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Profile from './Profile';

const apiMock = vi.hoisted(() => ({ getMe: vi.fn(), subscriptionSelf: vi.fn(), checkinStatus: vi.fn(), updateSelf: vi.fn(), changePassword: vi.fn() }));
vi.mock('../api', () => ({ api: apiMock }));
vi.mock('../components/Toast', () => ({ useToast: () => () => {} }));
vi.mock('../api/endpoints/oauth', () => ({
  fetchOauthAvailabilitySafe: async () => null,
  isOauthProviderEnabled: () => true,
  oauthBindErrorI18nKey: () => '绑定失败',
}));

const user = { id: 'reader', username: 'Reader', email: 'reader@example.test', quota: 6000, used_quota: 50, remaining: 5835 };
const openProfile = () => render(<MemoryRouter><Profile /></MemoryRouter>);

beforeEach(() => {
  vi.resetAllMocks();
  window.localStorage.clear();
  window.localStorage.setItem('token', 'fixture-user-session');
  apiMock.subscriptionSelf.mockResolvedValue({ success: true, data: [] });
  apiMock.getMe.mockResolvedValue({ success: true, data: user });
  apiMock.checkinStatus.mockResolvedValue({ success: true, data: {
    enabled: true, checked_today: false, eligible: true, completed_calls: 3, required_calls: 3,
  } });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

const sub = (name: string, end: number, status = 'active', owner = 'reader', total = 6000, used = 0) => ({
  plan_name: name, user_id: owner, start_time: end - 30 * 86400, end_time: end, status, amount_total: total, amount_used: used,
});

describe('Profile overview and security', () => {
  it('shows server-reported quota, wallet and orders with the daily check-in', async () => {
    openProfile();
    expect(await screen.findByText('reader@example.test')).toBeTruthy();
    const summary = screen.getByRole('region', { name: '余额与签到' });
    expect(within(summary).getByText('5.83千')).toBeTruthy();
    expect(within(summary).getByText('(5,835 额度)')).toBeTruthy();
    expect(within(summary).queryByTitle('5,950 额度')).toBeNull();
    expect(within(summary).getByRole('link', { name: '我的订单' }).getAttribute('href')).toBe('/my-orders');
    expect((await within(summary).findByRole('button', { name: '立即签到' })).hasAttribute('disabled')).toBe(false);
  });

  it('keeps security actions visible and password fields accessible', async () => {
    openProfile();
    await screen.findByText('reader@example.test');
    const security = screen.getByRole('region', { name: '账户安全' });
    expect(within(security).getByLabelText('新密码')).toBeTruthy();
    expect(within(security).getByLabelText('确认新密码')).toBeTruthy();
    expect(within(security).getByRole('button', { name: '开始设置' })).toBeTruthy();
    expect(within(security).getByRole('heading', { name: '第三方账号' })).toBeTruthy();
  });

  it('does not invent a zero balance or offer TOTP setup while account data is unknown', async () => {
    apiMock.getMe.mockRejectedValueOnce(Object.assign(new Error('Account query failed: internal database details'), { status: 503 }));
    openProfile();
    expect(await screen.findByText('无法加载账户信息')).toBeTruthy();
    expect(screen.queryByText(/internal database/)).toBeNull();
    expect(screen.queryByRole('button', { name: '开始设置' })).toBeNull();
    const account = screen.getByRole('region', { name: '账户信息' });
    fireEvent.click(within(account).getByRole('button', { name: '重试' }));
    expect(await screen.findByText('reader@example.test')).toBeTruthy();
  });
});

describe('Profile subscription display does not change group or access', () => {
  it('shows highest unexpired plan, then Plus, then ordinary while the page stays open', async () => {
    vi.useFakeTimers();
    const now = 1_800_000_000;
    vi.setSystemTime(now * 1000);
    apiMock.getMe.mockResolvedValue({ success: true, data: { ...user, group: 'default' } });
    apiMock.subscriptionSelf.mockResolvedValue({ success: true, data: [
      sub('Plus', now + 10), sub('Pro', now + 5), sub('Pro 套餐', now + 20, 'cancelled'),
      sub('旧月卡', now - 1),
    ] });
    openProfile();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('Pro')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(screen.getByText('Plus')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(screen.getByText('普通用户')).toBeTruthy();
    expect(apiMock.updateSelf).not.toHaveBeenCalled();
  });

  it('falls back from depleted Pro to Plus, then ordinary; unlimited is not depleted', async () => {
    const end = Math.floor(Date.now() / 1000) + 3600;
    const usedPro = sub('Pro', end, 'active', 'reader', 100, 100);
    mockSchedule([usedPro, sub('Plus', end)]);
    openProfile();
    expect(await screen.findByText('Plus')).toBeTruthy();
    expect(screen.queryByText('Pro')).toBeNull();

    mockSchedule([usedPro, sub('Plus', end, 'active', 'reader', 100, 101)]);
    fireEvent(window, new Event('focus'));
    expect(await screen.findByText('普通用户')).toBeTruthy();

    mockSchedule([usedPro, sub('Plus', end, 'active', 'reader', 0, 500)]);
    fireEvent(window, new Event('focus'));
    expect(await screen.findByText('Plus')).toBeTruthy();

    function mockSchedule(data: ReturnType<typeof sub>[]) {
      apiMock.subscriptionSelf.mockResolvedValueOnce({ success: true, data });
    }
  });

  it('shows the true legacy plan name and does not interpret a failed or foreign response as ordinary', async () => {
    const now = Math.floor(Date.now() / 1000);
    apiMock.subscriptionSelf.mockResolvedValueOnce({ success: true, data: [sub('Pro', now + 90, 'active', 'foreign')] });
    openProfile();
    expect(await screen.findByText('暂时无法读取套餐')).toBeTruthy();
    expect(screen.queryByText('普通用户')).toBeNull();
    apiMock.subscriptionSelf.mockResolvedValueOnce({ success: true, data: [sub('旧月卡', now + 3600)] });
    const account = screen.getByRole('region', { name: '账户信息' });
    fireEvent.click(within(account).getByRole('button', { name: '重试' }));
    expect(await screen.findByText('旧月卡')).toBeTruthy();
  });
});

describe('Profile hierarchy and quick navigation', () => {
  it('links the frequently used sections in order without duplicating wallet shortcuts', async () => {
    openProfile();
    await screen.findByText('reader@example.test');
    const nav = screen.getByRole('navigation', { name: '个人中心导航' });
    expect(within(nav).getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
      '#profile-account', '#profile-wallet', '#daily-checkin', '#profile-password', '#profile-totp', '#profile-oauth',
    ]);
    for (const id of ['profile-account', 'profile-wallet', 'profile-totp', 'profile-oauth']) {
      expect(document.getElementById(id)).toBeTruthy();
    }
    const summary = screen.getByRole('region', { name: '余额与签到' });
    expect(within(summary).getByRole('link', { name: '打开个人钱包' }).getAttribute('href')).toBe('/wallet');
    expect(within(summary).getByRole('link', { name: '我的订单' }).getAttribute('href')).toBe('/my-orders');
  });

  it('keeps the low-frequency username form collapsed inside the account card', async () => {
    openProfile();
    await screen.findByText('reader@example.test');
    const account = screen.getByRole('region', { name: '账户信息' });
    const details = within(account).getByText('修改用户名').closest('details');
    expect(details).toBeTruthy();
    expect(details!.open).toBe(false);
    expect(details!.querySelector('form.profile-name-form')).toBeTruthy();
  });
});
