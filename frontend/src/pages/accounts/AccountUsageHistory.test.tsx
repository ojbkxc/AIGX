import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountUsageWindowPane } from './AccountSettingsPanes';
import type { Account } from './types';
import { getAccountUsageHistory } from './api';

const account = { id: 'a', tenant_id: 'tenant', provider: 'provider', generation: 2, revision: 1, status: 'active' } as Account;
const identity = { account_id: account.id, tenant_id: account.tenant_id, provider: account.provider, generation: account.generation };
const day = Date.parse('2026-12-25T12:00:00Z');
const reading = { ...identity, checked_at_ms: day, started_at_ms: day - 1000, resets_at_ms: day + 43200_000, unit: 'points', used: 0 };
const apiResult = (records: unknown[] = [reading], scope: Record<string, unknown> = identity) =>
  new Response(JSON.stringify({ success: true, data: { ...scope, records, retention_days: 14 } }), { status: 200 });

const now = Date.parse('2026-12-26T03:00:00Z');
beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(now); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('saved account usage history', () => {
  it('reads from the usage-window entry on explicit click and displays the recorded zero and UTC observation', async () => {
    const fetch = vi.fn().mockResolvedValue(apiResult());
    vi.stubGlobal('fetch', fetch);
    render(<AccountUsageWindowPane account={account} />);
    const history = within(screen.getByRole('region', { name: '用量历史' }));
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(history.getByRole('button', { name: '读取用量历史' }));
    expect(await history.findByText('0 points')).toBeTruthy();
    expect(history.getAllByText(/UTC$/)[0]?.getAttribute('datetime')).toBe('2026-12-25T12:00:00.000Z');
    expect(fetch).toHaveBeenCalledWith('/api/plugins/provider-accounts/a/usage/history', expect.objectContaining({
      method: 'GET', credentials: 'same-origin', cache: 'no-store', body: undefined,
    }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(history.getByText(/此服务器仅显示单账号查询保存的读数/)).toBeTruthy();
  });

  it('discloses merged task readings only when supported, including empty and invalid receipts', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(apiResult([], { ...identity, job_receipt_retention_ms: 86400_000 }))
      .mockResolvedValueOnce(apiResult([], { ...identity, job_receipt_retention_ms: '24h' }));
    vi.stubGlobal('fetch', fetch);
    render(<AccountUsageWindowPane account={account} />);
    const read = screen.getByRole('button', { name: '读取用量历史' });
    expect(screen.queryByText(/任务创建后的 24 小时/)).toBeNull();
    fireEvent.click(read);
    expect(await screen.findByText(/任务创建后的 24 小时/)).toBeTruthy();
    expect(screen.getByText('暂无已保存的用量历史。')).toBeTruthy();
    fireEvent.click(read);
    expect((await screen.findByRole('alert')).textContent).toContain('读取失败');
    expect(screen.queryByText(/任务创建后的 24 小时/)).toBeNull();
  });

  it('aborts on account scope change and does not display a late or foreign receipt', async () => {
    let resolve!: (response: Response) => void;
    const fetch = vi.fn().mockImplementationOnce(() => new Promise<Response>(r => { resolve = r; }))
      .mockResolvedValueOnce(apiResult());
    vi.stubGlobal('fetch', fetch);
    const view = render(<AccountUsageWindowPane account={account} />);
    fireEvent.click(screen.getByRole('button', { name: '读取用量历史' }));
    view.rerender(<AccountUsageWindowPane account={{ ...account, generation: 3 }} />);
    expect((fetch.mock.calls[0]?.[1] as RequestInit).signal?.aborted).toBe(true);
    resolve(apiResult());
    fireEvent.click(screen.getByRole('button', { name: '读取用量历史' }));
    expect((await screen.findByRole('alert')).textContent).toContain('账号已变化');
    expect(screen.queryByText('0 points')).toBeNull();
  });

  it('removes old rows on reload and distinguishes unavailable, empty, and retrieval failure', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(apiResult()).mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(apiResult([])).mockRejectedValueOnce(new Error('private internal detail'));
    vi.stubGlobal('fetch', fetch);
    render(<AccountUsageWindowPane account={account} />);
    const read = screen.getByRole('button', { name: '读取用量历史' });
    fireEvent.click(read);
    await screen.findByText('0 points');
    fireEvent.click(read);
    expect(screen.queryByText('0 points')).toBeNull();
    expect(await screen.findByText('此账号的用量历史暂不可用。')).toBeTruthy();
    fireEvent.click(read);
    expect(await screen.findByText('暂无已保存的用量历史。')).toBeTruthy();
    fireEvent.click(read);
    expect((await screen.findByRole('alert')).textContent).toContain('读取失败');
    expect(screen.queryByText('private internal detail')).toBeNull();
  });

  it('rejects duplicate UTC days, nonnumeric usage, and foreign nested account scope', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(apiResult([reading, reading]))
      .mockResolvedValueOnce(apiResult([{ ...reading, used: '0' }]))
      .mockResolvedValueOnce(apiResult([{ ...reading, tenant_id: 'foreign' }]));
    vi.stubGlobal('fetch', fetch);
    const read = () => getAccountUsageHistory(new AbortController().signal, account);
    await expect(read()).rejects.toThrow('ordering');
    await expect(read()).rejects.toThrow('observation');
    await expect(read()).resolves.toEqual({ kind: 'stale' });
  });
  it('accepts the first retained UTC date and rejects out-of-window or future observations', async () => {
    const make = (at: string) => {
      const ms = Date.parse(at);
      return { ...reading, checked_at_ms: ms, started_at_ms: ms - 1000, resets_at_ms: ms + 3600_000 };
    };
    const fetch = vi.fn().mockResolvedValueOnce(apiResult([make('2026-12-13T00:00:00Z')]))
      .mockResolvedValueOnce(apiResult([make('2026-12-12T23:59:59Z')]))
      .mockResolvedValueOnce(apiResult([make('2026-12-26T03:00:01Z')]));
    vi.stubGlobal('fetch', fetch);
    const read = () => getAccountUsageHistory(new AbortController().signal, account);
    await expect(read()).resolves.toMatchObject({ kind: 'ready' });
    await expect(read()).rejects.toThrow('outside retained dates');
    await expect(read()).rejects.toThrow('outside retained dates');
  });
});
