import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Diagnostics from './Diagnostics';

const { summary, breakers, probes, holdLookup, admin } = vi.hoisted(() => ({
  summary: vi.fn(),
  breakers: vi.fn(),
  probes: vi.fn(),
  holdLookup: vi.fn(),
  admin: vi.fn(),
}));

vi.mock('../api', () => ({
  api: { getDiagnosticsSummary: summary, getDiagnosticsBreakers: breakers, getDiagnosticsChannels: probes, getSubscriptionHoldEvidence: holdLookup },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }) }));
vi.mock('../lib/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/utils')>()),
  isAdmin: admin,
}));

const validSummary = {
  channels: { total: 0, enabled: 0, circuit_open: 0, circuit_halfopen: 0, cooldown: 0 },
  today_usage: { requests: 0, success_rate: 0, input_tokens: 0, output_tokens: 0 },
  errors_24h: { total_failures: 0, top: [] },
  runtime: { version: 'fixture' },
};
const emptyBreakers = { tracked: 0, open: 0, halfopen: 0, breakers: [] };
const lookupSummary = { success: true, data: { ...validSummary, subscription_pending_holds: {
  index_complete: true, pending_count: 1, pending_quota: 20, oldest_age_seconds: 50, unknown_age_count: 0,
} } };
const requestId = 'req-01234567-1234-4000-a000-0123456789ab';
const otherRequestId = 'req-01234567-1234-4000-a000-0123456789ac';
const committedMessage = '至少一笔订阅额度扣减已记录。这不代表整笔请求或钱包已结算。';
const unknownMessage = '没有足够证据，无法判断是否已结算。';

function mount() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><Diagnostics embedded /></QueryClientProvider>);
  return queryClient;
}

beforeEach(() => {
  summary.mockReset().mockResolvedValue({ success: true, data: validSummary });
  breakers.mockReset().mockResolvedValue({ success: true, data: emptyBreakers });
  probes.mockReset();
  holdLookup.mockReset();
  admin.mockReset().mockReturnValue(true);
});
afterEach(cleanup);

describe('渠道健康', () => {
  it('distinguishes a partial read of recorded holds from verified settlement', async () => {
    summary.mockResolvedValueOnce({ success: true, data: { ...validSummary, subscription_pending_holds: {
      index_complete: false, pending_count: 2, pending_quota: 480, oldest_age_seconds: 3950, unknown_age_count: 1,
    } } });
    mount();
    expect(await screen.findByText('订阅待核对预留')).toBeTruthy();
    expect(screen.getByText('480')).toBeTruthy();
    expect(screen.getByText('订阅索引加载不完整，仅展示已读取的记录。')).toBeTruthy();
    expect(screen.getByText(/不代表已扣费或可退款/)).toBeTruthy();
    expect(probes).not.toHaveBeenCalled();
  });

  it('uses a single explicit exact lookup and never labels missing evidence as settled', async () => {
    summary.mockResolvedValueOnce(lookupSummary);
    holdLookup.mockResolvedValueOnce({ success: true, data: { evidence: 'recorded_pending' } })
      .mockResolvedValueOnce({ success: true, data: { evidence: 'unknown' } });
    mount();
    const input = await screen.findByLabelText('按网关请求 ID 核对');
    const button = screen.getByRole<HTMLButtonElement>('button', { name: '查询' });
    expect(button.disabled).toBe(true);
    expect(holdLookup).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: requestId } });
    fireEvent.click(button);
    await screen.findByText('找到已记录的待核对预留，不代表已扣费。');
    expect(holdLookup).toHaveBeenCalledWith(requestId, expect.any(AbortSignal));
    fireEvent.change(input, { target: { value: otherRequestId } });
    expect(screen.queryByText('找到已记录的待核对预留，不代表已扣费。')).toBeNull();
    fireEvent.click(button);
    await screen.findByText(unknownMessage);
    expect(screen.queryByText(committedMessage)).toBeNull();
    expect(holdLookup).toHaveBeenCalledTimes(2);
    expect(probes).not.toHaveBeenCalled();
  });

  it('reports a recorded debit only for an explicitly queried subscription allocation', async () => {
    summary.mockResolvedValueOnce(lookupSummary);
    holdLookup.mockResolvedValueOnce({ success: true, data: { evidence: 'recorded_committed_allocation' } });
    mount();
    const input = await screen.findByLabelText('按网关请求 ID 核对');
    fireEvent.change(input, { target: { value: 'not-a-gateway-id' } });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '查询' }).disabled).toBe(true);
    fireEvent.change(input, { target: { value: requestId } });
    expect(holdLookup).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '查询' }));
    const result = await screen.findByText(committedMessage);
    expect(result.getAttribute('role')).toBe('status');
    expect(holdLookup).toHaveBeenCalledTimes(1);
    expect(holdLookup).toHaveBeenCalledWith(requestId, expect.any(AbortSignal));
    expect(probes).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: otherRequestId } });
    expect(screen.queryByText(committedMessage)).toBeNull();
  });

  it('does not attach a delayed recorded debit to a newly queried ID', async () => {
    summary.mockResolvedValueOnce(lookupSummary);
    let finishFirst!: (result: object) => void;
    holdLookup.mockReturnValueOnce(new Promise((resolve) => { finishFirst = resolve; }))
      .mockResolvedValueOnce({ success: true, data: { evidence: 'unknown' } });
    mount();
    const input = await screen.findByLabelText('按网关请求 ID 核对');
    fireEvent.change(input, { target: { value: requestId } });
    fireEvent.click(screen.getByRole('button', { name: '查询' }));
    const firstSignal = holdLookup.mock.calls[0][1] as AbortSignal;
    fireEvent.change(input, { target: { value: otherRequestId } });
    expect(firstSignal.aborted).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '查询' }));
    await screen.findByText(unknownMessage);
    await act(async () => { finishFirst({ success: true, data: { evidence: 'recorded_committed_allocation' } }); });
    expect(screen.getByText(unknownMessage)).toBeTruthy();
    expect(screen.queryByText(committedMessage)).toBeNull();
  });

  it('shows lookup failure rather than an invented debit when the endpoint is unavailable', async () => {
    summary.mockResolvedValueOnce(lookupSummary);
    holdLookup.mockRejectedValueOnce(new Error('404'))
      .mockResolvedValueOnce({ success: true, data: { evidence: 'another_backend_value' } });
    mount();
    const input = await screen.findByLabelText('按网关请求 ID 核对');
    fireEvent.change(input, { target: { value: requestId } });
    fireEvent.click(screen.getByRole('button', { name: '查询' }));
    await screen.findByText('暂时无法查询订阅预留，请重试。');
    expect(screen.queryByText(committedMessage)).toBeNull();
    expect(screen.queryByText(unknownMessage)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '查询' }));
    await screen.findByText('暂时无法查询订阅预留，请重试。');
    expect(screen.queryByText(committedMessage)).toBeNull();
    expect(screen.queryByText(unknownMessage)).toBeNull();
  });

  it('does not report zero holds when an older backend does not return that field', async () => {
    mount();
    await screen.findByText('暂无熔断记录。');
    expect(screen.queryByText('订阅待核对预留')).toBeNull();
    expect(screen.queryByLabelText('按网关请求 ID 核对')).toBeNull();
    expect(holdLookup).not.toHaveBeenCalled();
  });

  it('does not display malformed pending totals or allow their lookup', async () => {
    summary.mockResolvedValueOnce({ success: true, data: {
      ...validSummary, subscription_pending_holds: { index_complete: true, pending_count: 0 },
    } });
    mount();
    await screen.findByText('今日用量');
    expect(screen.queryByText('订阅待核对预留')).toBeNull();
    expect(screen.queryByLabelText('按网关请求 ID 核对')).toBeNull();
    expect(holdLookup).not.toHaveBeenCalled();
  });

  it('does not expose diagnostics or send requests for non-admin accounts', () => {
    admin.mockReturnValue(false);
    mount();
    expect(screen.getByText('无权限')).toBeTruthy();
    expect(screen.queryByLabelText('按网关请求 ID 核对')).toBeNull();
    expect(summary).not.toHaveBeenCalled();
    expect(breakers).not.toHaveBeenCalled();
    expect(holdLookup).not.toHaveBeenCalled();
    expect(probes).not.toHaveBeenCalled();
  });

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

  it('renders the backend top-error last_message and redacts credential-shaped text', async () => {
    summary.mockResolvedValueOnce({ success: true, data: {
      ...validSummary,
      errors_24h: {
        total_failures: 2,
        top: [
          { status_code: 429, count: 1, last_message: 'rate limited again' },
          { status_code: 500, count: 1, last_message: 'Bearer fixture-private-token' },
        ],
      },
    } });
    mount();
    expect(await screen.findByText('rate limited again')).toBeTruthy();
    expect(screen.getByText('429')).toBeTruthy();
    expect(screen.queryByText(/fixture-private-token/)).toBeNull();
  });
});
