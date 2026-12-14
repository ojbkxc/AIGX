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

const validSummary = {
  channels: { total: 0, enabled: 0, circuit_open: 0, circuit_halfopen: 0, cooldown: 0 },
  today_usage: { requests: 0, success_rate: 0, input_tokens: 0, output_tokens: 0 },
  errors_24h: { total_failures: 0, top: [] },
  runtime: { version: 'fixture' },
};
const emptyBreakers = { tracked: 0, open: 0, halfopen: 0, breakers: [] };

function mount() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><Diagnostics embedded /></QueryClientProvider>);
  return queryClient;
}

beforeEach(() => {
  summary.mockReset().mockResolvedValue({ success: true, data: validSummary });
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

  it('does not render unknown summary data as zero usage', async () => {
    summary.mockResolvedValueOnce({ success: true, data: { ...validSummary, channels: {} } });
    mount();
    expect(await screen.findByText('体检摘要加载失败')).toBeTruthy();
    expect(screen.queryByText('今日用量')).toBeNull();
  });

  it('keeps the last probe distinct from a timed-out probe and does not call unknown results unreachable', async () => {
    probes.mockResolvedValueOnce({ success: true, data: {
      probed: 1, alive: 0, deadline_secs: 30,
      channels: [{ channel_id: 'fixture', name: 'fixture-provider', result: 'future', latency_ms: 4, message: 'Authorization: Bearer fixture-private-key' }],
    } });
    probes.mockRejectedValueOnce(Object.assign(new Error('Channel probe batch deadline exceeded (30s)'), { status: 504 }));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '开始测活' }));
    expect(await screen.findByText('fixture-provider')).toBeTruthy();
    expect(screen.getByText('未确认')).toBeTruthy();
    expect(screen.queryByText('不可达')).toBeNull();
    expect(screen.queryByText(/fixture-private-key/)).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: '开始测活' }));
    expect((await screen.findByRole('alert')).textContent).toContain('本次测活超时，未收到完整结果。');
    expect(screen.getByRole('alert').textContent).toContain('下方保留上次测活结果。');
    expect(screen.getByText('fixture-provider')).toBeTruthy();
  });

  it('rejects an incomplete snapshot instead of displaying zero health problems', async () => {
    breakers.mockResolvedValueOnce({ success: true, data: { tracked: 0 } });
    mount();
    expect(await screen.findByText('熔断状态暂不可用。')).toBeTruthy();
    expect(screen.queryByText('暂无熔断记录。')).toBeNull();
  });
});
