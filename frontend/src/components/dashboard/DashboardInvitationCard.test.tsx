import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import { i18nReady } from '../../i18n';
import DashboardInvitationCard from './DashboardInvitationCard';

const mocks = vi.hoisted(() => ({
  getMe: vi.fn(),
  getAffCode: vi.fn(),
  referralCashback: vi.fn(),
  copyText: vi.fn(),
}));
vi.mock('../../api', () => ({ api: mocks }));
vi.mock('../../lib/clipboard', () => ({ copyText: mocks.copyText }));

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter><DashboardInvitationCard /></MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  await i18nReady;
  await i18n.changeLanguage('zh');
  vi.resetAllMocks();
  mocks.getMe.mockResolvedValue({ success: true, data: { id: 'self', aff_code: 'JM+8', aff_count: 2 } });
  mocks.referralCashback.mockResolvedValue({ success: true, data: { rate_percent: 5 } });
});

describe('Dashboard invitation card', () => {
  it('reads the real rate and invitation count, copies only on click and sends users to Wallet', async () => {
    mocks.copyText.mockResolvedValue(true);
    mount();
    const button = await screen.findByRole('button', { name: '复制邀请链接' });
    const link = `${window.location.origin}/register?aff=JM%2B8`;
    expect((screen.getByLabelText('你的邀请链接') as HTMLInputElement).value).toBe(link);
    expect(await screen.findByText('符合条件的充值返现 5%')).toBeTruthy();
    expect(screen.getByText('已邀请 2 人')).toBeTruthy();
    expect(screen.getByRole('link', { name: '在钱包查看推荐明细' }).getAttribute('href')).toBe('/wallet');
    expect(mocks.getAffCode).not.toHaveBeenCalled();
    expect(mocks.copyText).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(await screen.findByText('邀请链接已复制')).toBeTruthy();
    expect(mocks.copyText).toHaveBeenCalledWith(link);
  });

  it('does not generate a missing code upon viewing; code and clipboard actions stay distinct', async () => {
    mocks.getMe.mockResolvedValue({ success: true, data: { id: 'self', aff_code: '' } });
    mocks.getAffCode.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({ success: true, data: 'NEW1' });
    mocks.copyText.mockResolvedValue(false);
    mount();
    const create = await screen.findByRole('button', { name: '获取邀请链接' });
    expect(mocks.getAffCode).not.toHaveBeenCalled();
    fireEvent.click(create);
    expect(await screen.findByText('未能生成邀请链接，请重试。')).toBeTruthy();
    fireEvent.click(create);
    expect(await screen.findByText('邀请链接已就绪，可复制分享。')).toBeTruthy();
    expect(mocks.getAffCode).toHaveBeenCalledTimes(2);
    expect(mocks.copyText).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '复制邀请链接' }));
    expect(await screen.findByText('复制失败，请手动选中复制')).toBeTruthy();
    expect((screen.getByLabelText('你的邀请链接') as HTMLInputElement).readOnly).toBe(true);
  });

  it('never claims a rate or invite count from failed reads and retries each independently', async () => {
    mocks.getMe.mockResolvedValueOnce({ success: false, data: { id: 'self', aff_code: 'FAKE', aff_count: 0 } });
    mocks.referralCashback
      .mockResolvedValueOnce({ success: false, data: { rate_percent: 5 } })
      .mockResolvedValueOnce({ success: true, data: { rate_percent: 3 } });
    mount();
    const inviteRetry = await screen.findByRole('button', { name: '重试邀请信息' });
    const cashbackRetry = await screen.findByRole('button', { name: '重试返现比例' });
    expect(screen.queryByText(/符合条件的充值返现|已邀请 0 人/)).toBeNull();
    expect(screen.queryByRole('button', { name: /获取邀请链接|复制邀请链接/ })).toBeNull();
    fireEvent.click(cashbackRetry);
    expect(await screen.findByText('符合条件的充值返现 3%')).toBeTruthy();
    expect(mocks.getMe).toHaveBeenCalledTimes(1);
    fireEvent.click(inviteRetry);
    await waitFor(() => expect(screen.getByRole('button', { name: '复制邀请链接' })).toBeTruthy());
    expect(mocks.referralCashback).toHaveBeenCalledTimes(2);
  });
});
