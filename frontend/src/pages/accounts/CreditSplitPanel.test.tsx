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

vi.mock('../../api/client', () => ({ request: vi.fn() }));

import { request } from '../../api/client';
import CreditSplitPanel from './CreditSplitPanel';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('CreditSplitPanel (A2A v3.7.6 credit expiry split)', () => {
  it('lazy-loads on open and filters 使用/过期/全部 with real backend numbers', async () => {
    vi.mocked(request).mockResolvedValue({
      success: true,
      data: {
        range: '7d', startDate: '2026-05-11', endDate: '2026-05-17', currency: '积分',
        totalCreditUsed: 20, totalCreditExpired: 40, firstSnapshotAt: 1,
        accounts: [
          { id: 'a1', label: '账号甲', provider: 'workbuddy', creditUsed: 20, creditExpired: 40, resets: 0, partial: false, daily: [] },
        ],
      },
    } as never);

    render(<CreditSplitPanel />);
    // 默认折叠不发起请求
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /积分消耗（使用 \/ 过期拆分）/ }));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(request).toHaveBeenCalledWith(
      'GET',
      '/api/plugins/provider-accounts/credit-report?range=7d',
      null,
      expect.objectContaining({ signal: expect.any(Object) }),
    );
    expect(await screen.findByText('账号甲 · workbuddy')).toBeTruthy();

    // 仅使用口径下积分甲仍可显示；切到「仅过期」后全为 0 的账号被隐藏
    fireEvent.click(screen.getByRole('button', { name: '仅使用' }));
    expect(screen.getByText('账号甲 · workbuddy')).toBeTruthy();

    // 只含过期账号在「仅使用」下被过滤、在「仅过期」下出现
    vi.mocked(request).mockResolvedValue({
      success: true,
      data: {
        range: '7d', startDate: '2026-05-11', endDate: '2026-05-17', currency: '积分',
        totalCreditUsed: 0, totalCreditExpired: 40, firstSnapshotAt: 1,
        accounts: [
          { id: 'a2', label: '纯过期账号', creditUsed: 0, creditExpired: 40, resets: 0, partial: false, daily: [] },
        ],
      },
    } as never);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '14d' } });
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: '仅过期' }));
    expect(await screen.findByText('纯过期账号')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '仅使用' }));
    expect(screen.queryByText('纯过期账号')).toBeNull();
    expect(screen.getByText(/当前区间暂无该口径的积分采样记录/)).toBeTruthy();
  });

  it('reports request failure honestly without fake numbers', async () => {
    vi.mocked(request).mockRejectedValue(new Error('HTTP 503 unavailable'));
    render(<CreditSplitPanel />);
    fireEvent.click(screen.getByRole('button', { name: /积分消耗（使用 \/ 过期拆分）/ }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText(/HTTP 503 unavailable/)).toBeTruthy();
  });
});
