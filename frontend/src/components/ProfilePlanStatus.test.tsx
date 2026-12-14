import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import { i18nReady } from '../i18n';
import ProfilePlanStatus from './ProfilePlanStatus';

const subscriptionSelf = vi.hoisted(() => vi.fn());
vi.mock('../api', () => ({ api: { subscriptionSelf } }));
vi.mock('../api/auth-session', () => ({ getToken: () => 'fixture-session' }));

const now = Math.floor(Date.now() / 1000);
const pool = { user_id: 'u1', status: 'active', start_time: now - 3600, end_time: now + 3600, amount_total: 60, amount_used: 0 };
const mount = () => render(<MemoryRouter><ProfilePlanStatus owner="u1" /></MemoryRouter>);

beforeEach(async () => {
  await i18nReady;
  await i18n.changeLanguage('zh');
  subscriptionSelf.mockReset();
});

describe('Profile membership display', () => {
  it('takes the badge from the server and only names a currently eligible matching plan', async () => {
    subscriptionSelf.mockResolvedValue({ success: true, membership_tier: 'plus', data: [
      { ...pool, plan_name: 'Pro 套餐', end_time: now + 86400 },
      { ...pool, plan_name: 'Plus 已用完', membership_tier: 'plus', amount_used: 60 },
      { ...pool, plan_name: 'Plus 未开始', membership_tier: 'plus', start_time: now + 30, end_time: now + 90000 },
      { ...pool, plan_name: '实际月包', membership_tier: 'plus' },
    ] });
    mount();
    expect((await screen.findByText('Plus')).className).toBe('profile-badge');
    expect(screen.getByText('实际月包')).toBeTruthy();
    expect(screen.getByText(/到期时间/).getAttribute('datetime')).toBe(new Date((now + 3600) * 1000).toISOString());
    expect(screen.queryByText('Pro 套餐')).toBeNull();
    expect(screen.queryByText('Plus 未开始')).toBeNull();
  });

  it('never upgrades an unclassified plan named Pro on the new backend, but preserves legacy plan names', async () => {
    const data = [{ ...pool, plan_name: 'Pro 套餐' }];
    subscriptionSelf.mockResolvedValueOnce({ success: true, membership_tier: 'default', data })
      .mockResolvedValueOnce({ success: true, data });
    const first = mount();
    expect((await screen.findByText('普通用户')).className).toBe('profile-badge');
    expect(screen.getByText('Pro 套餐').className).toBe('profile-caption');
    first.unmount();
    mount();
    expect((await screen.findByText('Pro 套餐')).className).toBe('profile-badge');
  });

  it('treats unknown explicit tier data as unavailable until a successful retry', async () => {
    subscriptionSelf.mockResolvedValueOnce({ success: true, membership_tier: 'future-tier', data: [] })
      .mockResolvedValueOnce({ success: true, membership_tier: 'pro', data: [] });
    mount();
    expect(await screen.findByText('暂时无法读取套餐')).toBeTruthy();
    expect(screen.queryByText('普通用户')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('Pro')).toBeTruthy();
    expect(screen.queryByText(/到期时间/)).toBeNull();
  });
});
