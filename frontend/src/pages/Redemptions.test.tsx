import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Redemptions from './Redemptions';

const api = vi.hoisted(() => ({
  listRedemptions: vi.fn(),
  archiveUsedRedemptions: vi.fn(),
  exportRedemptions: vi.fn(),
}));
const download = vi.hoisted(() => vi.fn());
vi.mock('../api', () => ({ api }));
vi.mock('../components/Toast', () => ({ useToast: () => () => {} }));
vi.mock('../lib/format', () => ({ downloadText: download }));

const used = {
  id: 'used-record', code: 'completed-code-ABCD', status: 2, used_by: 'internal-owner',
  used_by_email: 'customer@example.test',
};

function openPage(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><Redemptions embedded /></QueryClientProvider>);
}

describe('Redemption history', () => {
  beforeEach(() => {
    api.listRedemptions.mockReset();
    api.archiveUsedRedemptions.mockReset();
    api.exportRedemptions.mockReset();
    download.mockReset();
  });
  afterEach(cleanup);

  it('shows email and switches to separate archived records without exposing IDs or full codes', async () => {
    api.listRedemptions.mockImplementation(({ archived }) => Promise.resolve({
      success: true,
      data: [archived === 'true' ? { ...used, code: undefined, code_suffix: 'ABCD' } : used],
      total: 1,
    }));
    openPage();
    expect(await screen.findByText('customer@example.test')).toBeTruthy();
    expect(screen.queryByText('internal-owner')).toBeNull();
    expect(screen.queryByText('completed-code-ABCD')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^已归档$/ }));
    expect(await screen.findByText('••••ABCD')).toBeTruthy();
    expect(screen.queryByText('completed-code-ABCD')).toBeNull();
    expect(screen.queryByText('internal-owner')).toBeNull();
    expect(api.listRedemptions).toHaveBeenLastCalledWith({ archived: 'true', page: '1', size: '20' });
  });

  it('only archives after a confirmation and reloads the current view', async () => {
    api.listRedemptions.mockResolvedValueOnce({ success: true, data: [used], total: 1 });
    api.listRedemptions.mockResolvedValue({ success: true, data: [], total: 0 });
    api.archiveUsedRedemptions.mockResolvedValue({ success: true, data: { archived: 1, failed: 0 } });
    openPage();
    await screen.findByText('customer@example.test');
    fireEvent.click(screen.getByRole('button', { name: '归档已使用的兑换码' }));
    expect(api.archiveUsedRedemptions).not.toHaveBeenCalled();
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: '确认归档' }));
    await waitFor(() => expect(api.archiveUsedRedemptions).toHaveBeenCalledOnce());
    expect(await screen.findByText('暂无兑换码')).toBeTruthy();
  });

  it('downloads CSV for the selected archive view', async () => {
    api.listRedemptions.mockResolvedValue({ success: true, data: [], total: 0 });
    api.exportRedemptions.mockResolvedValue(new Response('code_suffix,used_by_email\r\n', {
      headers: { 'content-type': 'text/csv; charset=utf-8' },
    }));
    openPage();
    fireEvent.click(screen.getByRole('button', { name: /^已归档$/ }));
    await screen.findByText('暂无已归档兑换码');
    fireEvent.click(screen.getByRole('button', { name: '导出 CSV' }));
    await waitFor(() => expect(download).toHaveBeenCalledWith(
      'archived-redemptions.csv', 'code_suffix,used_by_email\r\n',
    ));
    expect(api.exportRedemptions).toHaveBeenCalledWith(true);
  });

  it('passes selected status and batch filters to list and export requests', async () => {
    const batchRow = {
      ...used, id: 'batch-row', batch_id: 'batch-1', status: 1, used_by: undefined,
    };
    api.listRedemptions.mockResolvedValue({ success: true, data: [batchRow], total: 1, counts: { unused: 1 } });
    api.exportRedemptions.mockResolvedValue(new Response('code_suffix\r\n', {
      headers: { 'content-type': 'text/csv; charset=utf-8' },
    }));
    openPage();
    await screen.findByText('customer@example.test');
    fireEvent.change(screen.getByLabelText('兑换码状态'), { target: { value: 'pending' } });
    await waitFor(() => expect(api.listRedemptions).toHaveBeenLastCalledWith({
      archived: 'false', page: '1', size: '20', status: 'pending',
    }));

    fireEvent.click(await screen.findByRole('button', { name: /^批次 batch-1/ }));
    await waitFor(() => expect(api.listRedemptions).toHaveBeenLastCalledWith({
      archived: 'false', page: '1', size: '20', status: 'pending', batch_id: 'batch-1',
    }));
    expect(api.listRedemptions.mock.calls.every(([params]) => params.page === '1')).toBe(true);
    await waitFor(() => expect(
      screen.getByRole<HTMLButtonElement>('button', { name: '导出 CSV' }).disabled,
    ).toBe(false));

    fireEvent.click(screen.getByRole('button', { name: '导出 CSV' }));
    await waitFor(() => expect(api.exportRedemptions).toHaveBeenCalledWith(false, {
      status: 'pending', batch_id: 'batch-1',
    }));
  });
});
