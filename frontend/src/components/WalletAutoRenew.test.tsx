import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import { i18nReady } from '../i18n';
import WalletAutoRenew from './WalletAutoRenew';

const mock = vi.hoisted(() => ({ subscriptionAutoRenew: vi.fn(), setSubscriptionAutoRenew: vi.fn() }));
vi.mock('../api', () => ({ api: mock }));

const q = {
  plan_id: 'plus', plan_name: 'Plus', subscription_id: 'sub-1',
  next_due_at: 2_000_000_000, amount_quota: 5980, amount_cny: 29.9, terms_revision: 'quote-verified',
};
const quoteResult = { success: true, data: null, quotes: [q] };
const enabled = { success: true, data: { ...q, enabled: true, status: 'enabled' }, quotes: [q] };
const mount = (canTopUp = true) => render(
  <QueryClientProvider client={new QueryClient()}><WalletAutoRenew canTopUp={canTopUp} /></QueryClientProvider>,
);
beforeEach(async () => {
  await i18nReady;
  await i18n.changeLanguage('zh');
  vi.resetAllMocks();
  localStorage.setItem('token', 'fixture-member');
  mock.subscriptionAutoRenew.mockResolvedValue(quoteResult);
});
afterEach(() => { cleanup(); localStorage.clear(); });

describe('wallet-funded renewal consent', () => {
  it('links to the wallet top-up workspace when provided by its parent', async () => {
    render(<MemoryRouter initialEntries={['/wallet?tab=subscriptions']}>
      <QueryClientProvider client={new QueryClient()}>
        <WalletAutoRenew canTopUp topUpHref="/wallet?tab=topup&source=renewal" />
      </QueryClientProvider>
    </MemoryRouter>);
    const link = await screen.findByRole('link', { name: '去充值' });
    expect(link.getAttribute('href')).toBe('/wallet?tab=topup&source=renewal');
    expect(mock.setSubscriptionAutoRenew).not.toHaveBeenCalled();
  });

  it('asks for explicit consent to the server quote and does not alter a payment account', async () => {
    mock.subscriptionAutoRenew.mockResolvedValueOnce(quoteResult).mockResolvedValue(enabled);
    mock.setSubscriptionAutoRenew.mockResolvedValue(enabled);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '开启自动续费' }));
    expect(mock.setSubscriptionAutoRenew).not.toHaveBeenCalled();
    expect(screen.getByText(/每期扣 5,980 钱包额度/)).toBeTruthy();
    expect(screen.getByRole('link', { name: '去充值' }).getAttribute('href')).toBe('#wallet-topup');
    fireEvent.click(screen.getByRole('button', { name: '确认开启' }));
    expect(await screen.findByText('自动续费已开启')).toBeTruthy();
    expect(await screen.findByRole('button', { name: '关闭自动续费' })).toBeTruthy();
    expect(mock.setSubscriptionAutoRenew.mock.calls[0][0]).toEqual({
      enabled: true, subscription_id: q.subscription_id, terms_revision: q.terms_revision,
      amount_quota: q.amount_quota, amount_cny: q.amount_cny,
    });
  });

  it('requires choosing among multiple plans and reads persisted state after an ambiguous response', async () => {
    const second = { ...q, subscription_id: 'sub-2', plan_id: 'pro', plan_name: 'Pro' };
    mock.subscriptionAutoRenew.mockResolvedValueOnce({ ...quoteResult, quotes: [q, second] }).mockResolvedValue(quoteResult);
    mock.setSubscriptionAutoRenew.mockRejectedValue(new Error('network'));
    mount(false);
    const select = await screen.findByRole('combobox');
    const start = screen.getByRole('button', { name: '开启自动续费' }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.change(select, { target: { value: second.subscription_id } });
    fireEvent.click(start);
    fireEvent.click(screen.getByRole('button', { name: '确认开启' }));
    fireEvent.click(await screen.findByRole('button', { name: '刷新状态' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '开启自动续费' })).toBeTruthy());
    expect(mock.setSubscriptionAutoRenew).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('link', { name: '去充值' })).toBeNull();
  });

  it('names the agreement being replaced and binds confirmation to that exact version', async () => {
    const second = { ...q, subscription_id: 'sub-2', plan_id: 'pro', plan_name: 'Pro' };
    const agreement = { ...enabled.data, consent_revision: '41' };
    mock.subscriptionAutoRenew.mockResolvedValue({ ...enabled, data: agreement, quotes: [q, second] });
    mock.setSubscriptionAutoRenew.mockResolvedValue({ success: true, data: { ...second, enabled: true } });
    mount(false);
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: second.subscription_id } });
    fireEvent.click(screen.getByRole('button', { name: '更换续费套餐' }));
    expect(screen.getByText('更换后「Plus」不再自动续费。已购买的额度和到期日不变。')).toBeTruthy();
    expect(mock.setSubscriptionAutoRenew).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认开启' }));
    await waitFor(() => expect(mock.setSubscriptionAutoRenew).toHaveBeenCalledTimes(1));
    expect(mock.setSubscriptionAutoRenew.mock.calls[0][0]).toMatchObject({
      enabled: true, subscription_id: second.subscription_id,
      replaces: { subscription_id: q.subscription_id, consent_revision: '41' },
    });
  });

  it('can disable future renewal without cancelling or refunding the current subscription', async () => {
    mock.subscriptionAutoRenew.mockResolvedValueOnce(enabled).mockResolvedValue(quoteResult);
    mock.setSubscriptionAutoRenew.mockResolvedValue(quoteResult);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '关闭自动续费' }));
    expect(await screen.findByText('自动续费已关闭，本期套餐不变。')).toBeTruthy();
    expect(mock.setSubscriptionAutoRenew.mock.calls[0][0]).toEqual({ enabled: false });
    expect(screen.queryByText(/退款/)).toBeNull();
  });
});
