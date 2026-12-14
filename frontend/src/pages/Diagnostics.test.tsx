import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Diagnostics from './Diagnostics';

const { summary, breakers, probes } = vi.hoisted(() => ({
  summary: vi.fn(),
  breakers: vi.fn(),
  probes: vi.fn(),
}));

vi.mock('../api', () => ({
  api: { getDiagnosticsSummary: summary, getDiagnosticsBreakers: breakers, getDiagnosticsChannels: probes },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }) }));
vi.mock('../lib/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/utils')>()),
  isAdmin: () => true,
}));

const emptyBreakers = { tracked: 0, open: 0, halfopen: 0, breakers: [] };

function mount() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><Diagnostics embedded /></QueryClientProvider>);
  return queryClient;
}

beforeEach(() => {
  summary.mockReset().mockResolvedValue({ success: true, data: {} });
  breakers.mockReset().mockResolvedValue({ success: true, data: emptyBreakers });
  probes.mockReset();
});
afterEach(cleanup);

describe('渠道健康', () => {
  it('refreshes both read-only surfaces without sending active probes', async () => {
    mount();
    await screen.findByText('暂无熔断记录。');
    const refresh = screen.getByRole<HTMLButtonElement>('button', { name: '刷新' });
    await waitFor(() => expect(refresh.disabled).toBe(false));
    fireEvent.click(refresh);
    await waitFor(() => {
      expect(summary).toHaveBeenCalledTimes(2);
      expect(breakers).toHaveBeenCalledTimes(2);
    });
    expect(probes).not.toHaveBeenCalled();
  });

  it('distinguishes breaker read failure from a verified empty result; retries only the failed read', async () => {
    breakers.mockResolvedValueOnce({ success: false });
    mount();
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('熔断状态暂不可用。')).toBeTruthy();
    expect(screen.queryByText('暂无熔断记录。')).toBeNull();
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    expect(await screen.findByText('暂无熔断记录。')).toBeTruthy();
    expect(summary).toHaveBeenCalledTimes(1);
    expect(probes).not.toHaveBeenCalled();
  });

  it('keeps the breaker snapshot visible when the summary fails', async () => {
    summary.mockRejectedValueOnce(new Error('Summary unavailable'));
    mount();
    expect(await screen.findByText('Summary unavailable')).toBeTruthy();
    expect(await screen.findByText('暂无熔断记录。')).toBeTruthy();
  });

  it('rejects an incomplete snapshot instead of displaying zero health problems', async () => {
    breakers.mockResolvedValueOnce({ success: true, data: { tracked: 0 } });
    mount();
    expect(await screen.findByText('熔断状态暂不可用。')).toBeTruthy();
    expect(screen.queryByText('暂无熔断记录。')).toBeNull();
  });
});
