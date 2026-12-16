import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import Logs from './Logs';
import { ToastProvider } from '../components/Toast';
import { api } from '../api';
import { i18nReady } from '../i18n';
import { AUTH } from '../lib/storage-keys';
import { setQuotaPerYuan } from '../lib/quotaRate';

beforeEach(async () => {
  localStorage.clear();
  await i18nReady;
  await i18n.changeLanguage('zh');
  setQuotaPerYuan(1000);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('request log station billing confirmation', () => {
  it.each([false, true])('distinguishes unconfirmed charges and old zero charges (admin=%s)', async (admin) => {
    if (admin) localStorage.setItem(AUTH.ROLE, 'admin');
    vi.spyOn(api, 'getScheduledTasks').mockResolvedValue({ success: true, data: { tasks: [] } });
    vi.spyOn(api, 'listRequestLogs').mockResolvedValue({ success: true, total: 2, data: [
      { id: 'receipt-missing', model: 'station-voice', cost: admin ? 250 : 0, station_charge_unconfirmed: true,
        status_code: 200, channel_cost: 10, channel_cost_known: true },
      { id: 'legacy-zero', model: 'legacy-voice', cost: 0, status_code: 200 },
    ] });
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><ToastProvider><Logs /></ToastProvider></MemoryRouter>
    </QueryClientProvider>);
    const pendingRow = (await screen.findByText('station-voice')).closest('tr')!;
    expect(within(pendingRow).getByText('扣费待确认')).toBeTruthy();
    expect(within(pendingRow).queryByText(/¥/)).toBeNull();
    const oldRow = screen.getByText('legacy-voice').closest('tr')!;
    expect(within(oldRow).queryByText('扣费待确认')).toBeNull();
    expect(within(oldRow).getByText(/¥0/)).toBeTruthy();
    fireEvent.click(pendingRow);
    const detail = within(screen.getByRole('dialog'));
    expect(detail.getByText('费用（日志记录）').nextElementSibling?.textContent).toBe('扣费待确认');
    expect(detail.queryByText(/^(0|250) 额度/)).toBeNull();
    if (admin) {
      expect(detail.getByText('供应商成本').nextElementSibling?.textContent).toMatch(/估算/);
      expect(detail.getByText('利润').nextElementSibling?.textContent).toBe('—');
    } else {
      expect(detail.queryByText('供应商成本')).toBeNull();
      expect(detail.queryByText('利润')).toBeNull();
    }
  });
});
