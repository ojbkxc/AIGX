import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const voucherMock = vi.hoisted(() => ({
  getActiveCheckinVoucher: vi.fn(),
  claimCheckinVoucher: vi.fn(),
}));
vi.mock('../api/checkinVoucher', () => voucherMock);

const toastSpy = vi.hoisted(() => vi.fn());
vi.mock('./Toast', () => ({
  useToast: () => (message: string, type?: string) => toastSpy(message, type),
}));

import CheckinVoucherCard, { safeVoucherImage, safeVoucherHttps } from './CheckinVoucherCard';

const campaign = {
  id: 'beichen-default',
  sponsorName: '北辰 API',
  headline: '限时送体验额度',
  description: '北辰 API 专属兑换码',
  inviteUrl: 'https://beichenapi.com/register?aff=QWJJYF7PT8SY',
  imageUrl: 'https://agent2api.dev/ad-assets/beichen.png',
  imageDarkUrl: '',
  revision: 4,
};

describe('CheckinVoucherCard（真实活动/领取/持久化回执）', () => {
  beforeEach(() => {
    localStorage.clear();
    toastSpy.mockReset();
    voucherMock.getActiveCheckinVoucher.mockReset();
    voucherMock.claimCheckinVoucher.mockReset();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('活动未开启或接口失败时不渲染任何卡片', async () => {
    voucherMock.getActiveCheckinVoucher.mockResolvedValue({ active: false });
    const first = render(<CheckinVoucherCard />);
    await waitFor(() => expect(voucherMock.getActiveCheckinVoucher).toHaveBeenCalledTimes(1));
    expect(first.container.querySelector('.ck-voucher-card')).toBeNull();
    first.unmount();

    voucherMock.getActiveCheckinVoucher.mockRejectedValue(new Error('offline'));
    const second = render(<CheckinVoucherCard />);
    await waitFor(() => expect(voucherMock.getActiveCheckinVoucher).toHaveBeenCalledTimes(2));
    expect(second.container.querySelector('.ck-voucher-card')).toBeNull();
  });

  it('领取成功后展示真实兑换码、支持复制和打开 https 兑换页', async () => {
    voucherMock.getActiveCheckinVoucher.mockResolvedValue({ active: true, campaign, claimed: null });
    voucherMock.claimCheckinVoucher.mockResolvedValue({
      claimed: true,
      code: 'CODE-XYZ-9',
      campaignId: campaign.id,
      inviteUrl: campaign.inviteUrl,
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    render(<CheckinVoucherCard />);
    const claimBtn = await screen.findByRole('button', { name: '立即领取兑换码' });
    fireEvent.click(claimBtn);
    await waitFor(() => expect(screen.getByText('CODE-XYZ-9')).toBeTruthy());
    expect(voucherMock.claimCheckinVoucher).toHaveBeenCalledWith(campaign.id);
    expect(toastSpy).toHaveBeenCalledWith('兑换码已领取', 'success');

    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('CODE-XYZ-9'));

    fireEvent.click(screen.getByRole('button', { name: '去兑换' }));
    expect(openSpy).toHaveBeenCalledWith(campaign.inviteUrl, '_blank', 'noopener,noreferrer');
  });

  it('领取失败显示后端真实错误；售罄自动隐藏；不再提醒按活动持久化', async () => {
    voucherMock.getActiveCheckinVoucher.mockResolvedValue({ active: true, campaign, claimed: null });
    voucherMock.claimCheckinVoucher.mockRejectedValueOnce(new Error('官网福利服务暂不可用'));
    const { unmount } = render(<CheckinVoucherCard />);
    fireEvent.click(await screen.findByRole('button', { name: '立即领取兑换码' }));
    await waitFor(() => expect(toastSpy).toHaveBeenCalledWith('官网福利服务暂不可用', 'error'));

    voucherMock.claimCheckinVoucher.mockResolvedValueOnce({ soldOut: true, message: '当前兑换码已领完' });
    fireEvent.click(screen.getByRole('button', { name: '立即领取兑换码' }));
    await waitFor(() => expect(document.querySelector('.ck-voucher-card')).toBeNull());
    unmount();

    voucherMock.getActiveCheckinVoucher.mockResolvedValue({ active: true, campaign, claimed: null });
    const again = render(<CheckinVoucherCard />);
    fireEvent.click(await screen.findByRole('button', { name: '不再提醒' }));
    expect(localStorage.getItem(`aigx:voucher:dismissed:${campaign.id}`)).toBe('1');
    again.unmount();

    render(<CheckinVoucherCard />);
    await waitFor(() => expect(voucherMock.getActiveCheckinVoucher).toHaveBeenCalled());
    expect(document.querySelector('.ck-voucher-card')).toBeNull();
  });

  it('兑换链接与图片白名单校验拒绝非 https、带凭证及非官方图床', () => {
    expect(safeVoucherHttps('https://beichenapi.com/register')).toBe(true);
    expect(safeVoucherHttps('http://beichenapi.com/')).toBe(false);
    expect(safeVoucherHttps('https://u:p@beichenapi.com/')).toBe(false);
    expect(safeVoucherImage('https://agent2api.dev/ad-assets/beichen.png')).toBe('https://agent2api.dev/ad-assets/beichen.png');
    expect(safeVoucherImage('https://agent2api.dev/ad-assets/beichen.png?track=1')).toBe('');
    expect(safeVoucherImage('https://evil.example.com/x.png')).toBe('');
  });
});
