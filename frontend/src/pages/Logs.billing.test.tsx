import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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
    vi.spyOn(api, 'listRequestLogs').mockResolvedValue({ success: true, total: 4, data: [
      { id: 'receipt-missing', model: 'station-voice', cost: admin ? 250 : 0, station_charge_unconfirmed: true,
        status_code: 200, channel_cost: 10, channel_cost_known: true },
      { id: 'legacy-zero', model: 'legacy-voice', cost: 0, status_code: 200 },
      { id: 'missing-cost', model: 'missing-cost-model', status_code: 200 },
      { id: 'recorded-positive', model: 'recorded-positive-model', cost: 250, status_code: 200 },
    ] });
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><ToastProvider><Logs /></ToastProvider></MemoryRouter>
    </QueryClientProvider>);
    const pendingRow = (await screen.findByText('station-voice')).closest('tr')!;
    expect(within(pendingRow).getByText('扣费待确认')).toBeTruthy();
    expect(within(pendingRow).queryByText(/¥/)).toBeNull();
    const oldRow = screen.getByText('legacy-voice').closest('tr')!;
    expect(within(oldRow).queryByText('扣费待确认')).toBeNull();
    expect(within(oldRow).getByText(admin ? /¥0/ : /^0 额度$/)).toBeTruthy();
    if (!admin) {
      const heading = screen.getByRole('columnheader', { name: '费用（日志记录）' });
      const idx = screen.getAllByRole('columnheader').indexOf(heading);
      expect(screen.getByText('missing-cost-model').closest('tr')!.cells[idx].textContent).toBe('—');
      expect(screen.getByText('recorded-positive-model').closest('tr')!.cells[idx].textContent).toBe('250 额度');
      expect(within(oldRow).queryByText(/¥/)).toBeNull();
    }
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

describe('administrator channel attribution', () => {
  it('separates a recorded failed attempt, missing final evidence and a confirmed route', async () => {
    localStorage.setItem(AUTH.ROLE, 'admin');
    vi.spyOn(api, 'getScheduledTasks').mockResolvedValue({ success: true, data: { tasks: [] } });
    vi.spyOn(api, 'listRequestLogs').mockResolvedValue({ success: true, total: 3, data: [
      { id: 'failed', model: 'failed-model', status_code: 404, channel_id: 'old', channel_name: 'failed-channel',
        provider: 'openai_compatible', selected_channel: 'old',
        attempt_details: [{ channelId: 'old', channelName: 'failed-channel', status: 404 }] },
      { id: 'hint', model: 'hint-model', status_code: 200, channel_id: 'hint', channel_name: 'hint-channel' },
      { id: 'ok', model: 'true-model', status_code: 200, attempts: 3, channel_id: 'winner', selected_channel: 'winner',
        channel_name: 'true-channel' },
    ] });
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><ToastProvider><Logs /></ToastProvider></MemoryRouter>
    </QueryClientProvider>);
    const failed = (await screen.findByText('failed-model')).closest('tr')!;
    expect(within(failed).getByText('最后记录的失败尝试')).toBeTruthy();
    expect(within(failed).getByText('failed-channel')).toBeTruthy();
    expect(within(screen.getByText('hint-model').closest('tr')!).getByText('最终渠道未确认')).toBeTruthy();
    const ok = screen.getByText('true-model').closest('tr')!;
    const headers = screen.getAllByRole('columnheader');
    const index = headers.findIndex((h) => h.textContent?.includes('尝试次数'));
    expect(index).toBeGreaterThanOrEqual(0);
    expect(ok.cells[index].textContent).toBe('3');
    expect(failed.cells[index].textContent).toBe('1');
    expect(within(ok).getByText('true-channel')).toBeTruthy();
    expect(within(ok).queryByText('最终渠道未确认')).toBeNull();

    vi.spyOn(api, 'getRouteReplay').mockResolvedValue({
      success: true, data: { status_code: 404, candidate_channels: ['old'], selected_channel: 'old' },
    });
    fireEvent.click(failed);
    const detail = within(screen.getByRole('dialog'));
    expect(detail.getByText('渠道记录状态').nextElementSibling?.textContent).toBe('最后记录的失败尝试');
    fireEvent.click(detail.getByRole('tab', { name: '路由回放' }));
    expect(detail.queryByText(/^选中$/)).toBeNull();
    expect(within(await detail.findByRole('region', { name: '历史请求摘要' })).getByText('最终渠道：未记录')).toBeTruthy();
  });
});

it('does not confuse an HTTP 200 response with a successful request outcome', async () => {
  localStorage.setItem(AUTH.ROLE, 'admin');
  vi.spyOn(api, 'getScheduledTasks').mockResolvedValue({ success: true, data: { tasks: [] } });
  vi.spyOn(api, 'listRequestLogs').mockResolvedValue({ success: true, total: 3, data: [
    { id: 'failed-200', model: 'reported-failure', status_code: 200, outcome: 'error' },
    { id: 'cache-200', model: 'reported-success', status_code: 200, outcome: 'ok', cache_hit: true },
    { id: 'legacy-200', model: 'legacy-response', status_code: 200 },
  ] });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter><ToastProvider><Logs /></ToastProvider></MemoryRouter>
  </QueryClientProvider>);
  const failed = within((await screen.findByText('reported-failure')).closest('tr')!);
  expect(failed.getByText('失败')).toBeTruthy();
  expect(failed.getByText('200').classList.contains('badge-neutral')).toBe(true);
  expect(within(screen.getByText('reported-success').closest('tr')!).getByText('成功')).toBeTruthy();
  const legacy = within(screen.getByText('legacy-response').closest('tr')!);
  expect(legacy.queryByText('成功')).toBeNull();
  expect(legacy.queryByText('失败')).toBeNull();
});

it('filters customer logs by the exact opaque ID from masked owned keys', async () => {
  localStorage.setItem(AUTH.TOKEN, 'test-session');
  vi.spyOn(api, 'listTokens').mockResolvedValue({ success: true, data: [
    { id: 'opaque-id-1', name: 'Sandbox', key: 'masked-placeholder-a' },
    { id: 'other-opaque-id-1', name: 'Production', key: 'masked-placeholder-b' },
  ] });
  vi.spyOn(api, 'getScheduledTasks').mockResolvedValue({ success: true, data: { tasks: [] } });
  const list = vi.spyOn(api, 'listRequestLogs').mockResolvedValue({ success: true, total: 0, data: [] });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter><ToastProvider><Logs /></ToastProvider></MemoryRouter>
  </QueryClientProvider>);
  const select = await screen.findByRole('combobox', { name: '按我的 API 密钥筛选' });
  expect(within(select).queryByText(/masked-placeholder/)).toBeNull();
  expect(list.mock.lastCall?.[0]).not.toHaveProperty('key_id');
  await act(async () => { fireEvent.change(select, { target: { value: 'opaque-id-1' } }); });
  expect(list.mock.lastCall?.[0]).toMatchObject({ key_id: 'opaque-id-1', page: 1 });
  expect(list.mock.lastCall?.[0]).not.toHaveProperty('key_suffix');
  // Export failure avoids download side effects while proving both formats use the applied selection.
  const exportFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    new Response(JSON.stringify({ error: 'test export failed' }), { status: 500 }));
  try {
    for (const format of ['CSV', 'JSON']) {
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: `导出 ${format}` })); });
      const call = exportFetch.mock.lastCall?.[0] as string;
      expect(call).toContain('/api/logs/requests/export?');
      expect(new URL(call, 'https://test.invalid').searchParams.get('format')).toBe(format.toLowerCase());
      expect(new URL(call, 'https://test.invalid').searchParams.get('key_id')).toBe('opaque-id-1');
      expect(new URL(call, 'https://test.invalid').searchParams.has('key_suffix')).toBe(false);
    }
  } finally {
    exportFetch.mockRestore();
  }
  await act(async () => { fireEvent.change(select, { target: { value: 'other-opaque-id-1' } }); });
  expect(list.mock.lastCall?.[0]).toMatchObject({ key_id: 'other-opaque-id-1' });
  await act(async () => { fireEvent.change(select, { target: { value: '' } }); });
  expect(list.mock.lastCall?.[0]).not.toHaveProperty('key_id');
});

it('blocks broader customer exports until draft filters are applied, but allows equivalent filters', async () => {
  vi.spyOn(api, 'getScheduledTasks').mockResolvedValue({ success: true, data: { tasks: [] } });
  const list = vi.spyOn(api, 'listRequestLogs').mockResolvedValue({ success: true, total: 0, data: [] });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter><ToastProvider><Logs /></ToastProvider></MemoryRouter>
  </QueryClientProvider>);
  const input = await screen.findByRole('textbox', { name: '关键词' });
  const buttons = ['CSV', 'JSON'].map(format => screen.getByRole<HTMLButtonElement>('button', { name: `导出 ${format}` }));
  const hint = '先点击「查询」应用筛选，再导出日志。';
  const exportFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
  fireEvent.change(input, { target: { value: '   ' } });
  for (const button of buttons) expect(button.disabled).toBe(false);
  fireEvent.change(input, { target: { value: '  sample  ' } });
  expect(screen.getByText(hint)).toBeTruthy();
  for (const button of buttons) {
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
  }
  expect(exportFetch).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '查询' })); });
  expect(list.mock.lastCall?.[0]).toMatchObject({ keyword: 'sample' });
  expect(screen.queryByText(hint)).toBeNull();
  for (const button of buttons) {
    expect(button.disabled).toBe(false);
    await act(async () => { fireEvent.click(button); });
    const params = new URL(String(exportFetch.mock.lastCall?.[0]), 'https://example.invalid').searchParams;
    expect(params.get('keyword')).toBe('sample');
    expect(params.get('format')).toBe(button.textContent?.includes('CSV') ? 'csv' : 'json');
  }
});
