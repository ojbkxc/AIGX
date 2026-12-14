import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { LinkedRequestLog } from './Logs';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('../api', () => ({ api: { getExactRequestLog: lookup } }));
vi.mock('../components/LogDetailDialogs', () => ({
  RequestLogDetail: ({ log, admin }: { log: { id: string }; admin: boolean }) =>
    <p>{log.id} {admin ? 'admin' : 'member'}</p>,
  AuditLogDetail: () => null,
}));

afterEach(() => { cleanup(); lookup.mockReset(); });

describe('exact log support handoff', () => {
  it('opens the authorized result with ordinary member rendering', async () => {
    lookup.mockResolvedValue({ success: true, data: { id: 'log-9' } });
    render(<LinkedRequestLog id="req-9" admin={false} onClose={vi.fn()} />);
    expect(await screen.findByText('log-9 member')).toBeTruthy();
    expect(lookup).toHaveBeenCalledWith('req-9', expect.any(AbortSignal));
  });

  it('uses an opaque unavailable state, then retries the same exact request', async () => {
    lookup.mockRejectedValueOnce(Object.assign(new Error('Not found'), { status: 404 }));
    lookup.mockResolvedValueOnce({ success: true, data: { id: 'log-9' } });
    render(<LinkedRequestLog id="req-9" admin={false} onClose={vi.fn()} />);
    expect(await screen.findByText(/未找到可查看的请求记录/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('log-9 member')).toBeTruthy();
    expect(lookup.mock.calls.map(([id]) => id)).toEqual(['req-9', 'req-9']);
  });
});
