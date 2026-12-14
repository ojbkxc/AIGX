import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Profile from './Profile';

const apiMock = vi.hoisted(() => ({ getMe: vi.fn(), checkinStatus: vi.fn(), updateSelf: vi.fn(), changePassword: vi.fn() }));
vi.mock('../api', () => ({ api: apiMock }));
vi.mock('../components/Toast', () => ({ useToast: () => () => {} }));
vi.mock('../api/endpoints/oauth', () => ({
  fetchOauthAvailabilitySafe: async () => null,
  isOauthProviderEnabled: () => true,
  oauthBindErrorI18nKey: () => '绑定失败',
}));

const user = { username: 'Reader', email: 'reader@example.test', quota: 6000, used_quota: 50, remaining: 5835 };
const openProfile = () => render(<MemoryRouter><Profile /></MemoryRouter>);

beforeEach(() => {
  vi.resetAllMocks();
  window.localStorage.clear();
  apiMock.getMe.mockResolvedValue({ success: true, data: user });
  apiMock.checkinStatus.mockResolvedValue({ success: true, data: {
    enabled: true, checked_today: false, min_quota: 100, max_quota: 100,
  } });
});
afterEach(cleanup);

describe('Profile overview and security', () => {
  it('shows server-reported quota, wallet and orders with the daily check-in', async () => {
    openProfile();
    expect(await screen.findByText('reader@example.test')).toBeTruthy();
    const summary = screen.getByRole('region', { name: '余额与签到' });
    expect(within(summary).getByText('5,835')).toBeTruthy();
    expect(within(summary).queryByText('5,950')).toBeNull();
    expect(within(summary).getByRole('link', { name: '我的订单' }).getAttribute('href')).toBe('/my-orders');
    expect(await within(summary).findByRole('button', { name: '立即签到' })).toBeTruthy();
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
    apiMock.getMe.mockRejectedValueOnce(new Error('Account query failed'));
    openProfile();
    expect(await screen.findByText('Account query failed')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '开始设置' })).toBeNull();
    const account = screen.getByRole('region', { name: '账户信息' });
    fireEvent.click(within(account).getByRole('button', { name: '重试' }));
    expect(await screen.findByText('reader@example.test')).toBeTruthy();
  });
});
