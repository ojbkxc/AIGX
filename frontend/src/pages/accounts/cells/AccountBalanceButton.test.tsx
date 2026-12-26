import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AccountBalanceButton from './AccountBalanceButton';
import { querySingleAccountUsage } from '../api';
import type { Account } from '../types';

vi.mock('../api', () => ({
  querySingleAccountUsage: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh', resolvedLanguage: 'zh', isInitialized: false, exists: () => false } }),
}));

const accountId = '123e4567-e89b-42d3-a456-426614174000';
const account = {
  id: accountId,
  provider: 'demo-provider',
  label: '测试账号',
  tenant_id: 'default',
  status: 'active',
  revision: 1,
  generation: 1,
} as Account;

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

beforeEach(() => {
  vi.mocked(querySingleAccountUsage).mockReset();
});

describe('AccountBalanceButton', () => {
  it('queries on click and renders compact balance summary with 重查 and 明细', async () => {
    vi.mocked(querySingleAccountUsage).mockResolvedValue({
      account_id: accountId,
      provider: 'demo-provider',
      supported: true,
      usage: { balance: 12.5, unit: 'USD' },
    });
    const onOpenDetail = vi.fn();
    render(<AccountBalanceButton account={account} onOpenDetail={onOpenDetail} />);
    expect(querySingleAccountUsage).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '余额' }));
    await screen.findByText(/余额: 12.5/);
    expect(querySingleAccountUsage).toHaveBeenCalledWith(expect.any(AbortSignal), accountId);

    fireEvent.click(screen.getByRole('button', { name: '明细' }));
    expect(onOpenDetail).toHaveBeenCalledWith(accountId);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('用量与额度明细');
  });

  it('re-queries via 重查 and refreshes the displayed reading', async () => {
    vi.mocked(querySingleAccountUsage)
      .mockResolvedValueOnce({ account_id: accountId, provider: 'demo-provider', supported: true, usage: { balance: 10, unit: 'USD' } })
      .mockResolvedValueOnce({ account_id: accountId, provider: 'demo-provider', supported: true, usage: { balance: 25, unit: 'USD' } });
    render(<AccountBalanceButton account={account} />);
    fireEvent.click(screen.getByRole('button', { name: '余额' }));
    await screen.findByText(/余额: 10/);

    fireEvent.click(screen.getByRole('button', { name: '重查' }));
    await screen.findByText(/余额: 25/);
    expect(screen.queryByText(/余额: 10/)).toBeNull();
    expect(querySingleAccountUsage).toHaveBeenCalledTimes(2);
  });

  it('supports cancelling an in-flight query and resets state without an error', async () => {
    vi.mocked(querySingleAccountUsage).mockImplementation((_signal) => new Promise((_resolve, reject) => {
      _signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    render(<AccountBalanceButton account={account} />);
    fireEvent.click(screen.getByRole('button', { name: '余额' }));
    expect(await screen.findByText('查询中…')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByText('查询中…')).toBeNull());
    expect(screen.getByRole('button', { name: '余额' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();

    const signal = vi.mocked(querySingleAccountUsage).mock.calls[0]![0];
    expect(signal.aborted).toBe(true);
  });

  it('shows failure reason with retry and recovers on retry', async () => {
    vi.mocked(querySingleAccountUsage)
      .mockRejectedValueOnce(Object.assign(new Error('upstream timeout'), { status: 502 }))
      .mockResolvedValueOnce({ account_id: accountId, provider: 'demo-provider', supported: true, usage: { balance: 7, unit: 'USD' } });
    render(<AccountBalanceButton account={account} />);
    fireEvent.click(screen.getByRole('button', { name: '余额' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('upstream timeout');
    expect(alert.textContent).toContain('HTTP 502');

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText(/余额: 7/);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('explains unsupported results instead of fabricating a zero', async () => {
    vi.mocked(querySingleAccountUsage).mockResolvedValue({
      account_id: accountId,
      provider: 'demo-provider',
      supported: false,
      reason: 'provider_usage_query_unsupported',
    });
    render(<AccountBalanceButton account={account} />);
    fireEvent.click(screen.getByRole('button', { name: '余额' }));
    await screen.findByText(/provider_usage_query_unsupported/);
    expect(screen.getByText(/暂不支持/).textContent).toContain('暂不支持');
    expect(screen.queryByText(/余额: 0/)).toBeNull();
    expect(screen.queryByRole('button', { name: '明细' })).toBeNull();
  });

  it('never displays a foreign provider or a receipt from an old credential generation', async () => {
    const reading = { account_id: accountId, provider: account.provider, supported: true, usage: { balance: 99 } };
    const view = render(<AccountBalanceButton account={account} initialItem={{ ...reading, provider: 'other-provider' }} />);
    expect(screen.queryByText(/余额: 99/)).toBeNull();
    view.rerender(<AccountBalanceButton account={account} initialItem={reading} />);
    expect(await screen.findByText(/余额: 99/)).toBeTruthy();
    view.rerender(<AccountBalanceButton account={{ ...account, generation: 2, revision: 2 }} initialItem={reading} />);
    expect(screen.queryByText(/余额: 99/)).toBeNull();
    vi.mocked(querySingleAccountUsage).mockResolvedValue({ account_id: accountId, supported: true, usage: { balance: 777 } });
    fireEvent.click(screen.getByRole('button', { name: '余额' }));
    await screen.findByRole('alert');
    expect(screen.queryByText(/777/)).toBeNull();
  });

  it('rejects a foreign account receipt', async () => {
    vi.mocked(querySingleAccountUsage).mockResolvedValueOnce({
      account_id: '99999999-e89b-42d3-a456-426614174999',
      supported: true,
      usage: { balance: 999 },
    });
    render(<AccountBalanceButton account={account} />);
    fireEvent.click(screen.getByRole('button', { name: '余额' }));
    await screen.findByRole('alert');
    expect(screen.queryByText(/999/)).toBeNull();
  });

  it('aborts pending work on unmount', async () => {
    vi.mocked(querySingleAccountUsage).mockImplementation(() => new Promise(() => {}));
    const view = render(<AccountBalanceButton account={account} />);
    fireEvent.click(view.getByRole('button', { name: '余额' }));
    await waitFor(() => expect(querySingleAccountUsage).toHaveBeenCalledTimes(1));
    const signal = vi.mocked(querySingleAccountUsage).mock.calls[0]![0];
    view.unmount();
    expect(signal.aborted).toBe(true);
  });
});
