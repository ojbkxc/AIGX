import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { endpoints as storageReports } from './storage_reports';
import { endpoints as subscriptions } from './subscriptions';
import { endpoints as tickets } from './tickets';
import { endpoints as usersModels } from './users_models';

vi.mock('../auth-session', () => ({
  authHeaders: () => ({ Authorization: 'Bearer fixture-token' }),
  getToken: () => 'fixture-token',
  handleUnauthorized: vi.fn(),
}));

const jsonResponse = (): Response => new Response(
  JSON.stringify({ success: true, data: [], items: [], total: 0 }),
  { status: 200, headers: { 'Content-Type': 'application/json' } },
);

const fetchMock = vi.fn<Parameters<typeof fetch>, Promise<Response>>(async () => jsonResponse());

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function lastRequest(): { url: URL; init: RequestInit } {
  const call = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
  return {
    url: new URL(String(call[0]), 'http://localhost'),
    init: (call[1] ?? {}) as RequestInit,
  };
}

describe('orders/payment/wallet query parameter contract', () => {
  it('listOrders encodes filters and omits empty ones', async () => {
    await storageReports.listOrders({ page: 1, page_size: 20, keyword: '', status: '' });
    let request = lastRequest();
    expect(request.url.pathname).toBe('/api/orders');
    expect([...request.url.searchParams.keys()]).toEqual(['page', 'page_size']);
    expect(request.url.searchParams.get('page')).toBe('1');
    expect(request.url.searchParams.get('page_size')).toBe('20');

    await storageReports.listOrders({
      page: 2, page_size: 50, keyword: '线下 备注+plus&x', account: 'a+b@example.test', status: 'archived',
    });
    request = lastRequest();
    expect(request.url.searchParams.get('page')).toBe('2');
    expect(request.url.searchParams.get('keyword')).toBe('线下 备注+plus&x');
    expect(request.url.searchParams.get('account')).toBe('a+b@example.test');
    expect(request.url.searchParams.get('status')).toBe('archived');
  });

  it('adminListSubscriptionOrders sends order_type, status and account filters', async () => {
    await subscriptions.adminListSubscriptionOrders({
      page: 1, page_size: 20, keyword: '', account: 'sub@example.test', order_type: 'renew', status: 'cancelled',
    });
    const { url } = lastRequest();
    expect(url.pathname).toBe('/api/admin/subscription-orders');
    expect(url.searchParams.get('account')).toBe('sub@example.test');
    expect(url.searchParams.get('order_type')).toBe('renew');
    expect(url.searchParams.get('status')).toBe('cancelled');
    expect(url.searchParams.has('keyword')).toBe(false);
  });

  it('listRedemptions and exportRedemptions share archived/status/batch_id filters', async () => {
    await storageReports.listRedemptions({
      page: '1', size: '20', archived: 'false', status: 'used', batch_id: 'batch-1',
    });
    let request = lastRequest();
    expect(request.url.pathname).toBe('/api/redemptions');
    expect(request.url.searchParams.get('archived')).toBe('false');
    expect(request.url.searchParams.get('status')).toBe('used');
    expect(request.url.searchParams.get('batch_id')).toBe('batch-1');

    await storageReports.exportRedemptions(true, { status: 'pending', batch_id: 'batch 1' });
    request = lastRequest();
    expect(request.url.pathname).toBe('/api/redemptions/export');
    expect(request.url.searchParams.get('archived')).toBe('true');
    expect(request.url.searchParams.get('status')).toBe('pending');
    expect(request.url.searchParams.get('batch_id')).toBe('batch 1');
    expect((request.init.headers as Record<string, string>).Authorization).toBe('Bearer fixture-token');
  });

  it('walletLedger encodes cursor/limit and the target user path', async () => {
    await tickets.walletLedger();
    let request = lastRequest();
    expect(request.url.pathname).toBe('/api/user/wallet/ledger');
    expect(request.url.searchParams.get('limit')).toBe('25');
    expect(request.url.searchParams.has('cursor')).toBe(false);

    await tickets.walletLedger({ userId: 'u 1', limit: 5, cursor: 'v1-00000000000000000005' });
    request = lastRequest();
    expect(request.url.pathname).toBe('/api/users/u%201/quota-ledger');
    expect(request.url.searchParams.get('limit')).toBe('5');
    expect(request.url.searchParams.get('cursor')).toBe('v1-00000000000000000005');
  });

  it('manual-order user search sends identity_only plus keyword/page/size', async () => {
    await usersModels.listUsers({ page: 1, size: 10, keyword: 'test@example.test', identity_only: 'true' });
    const { url } = lastRequest();
    expect(url.pathname).toBe('/api/users');
    expect(url.searchParams.get('page')).toBe('1');
    expect(url.searchParams.get('size')).toBe('10');
    expect(url.searchParams.get('keyword')).toBe('test@example.test');
    expect(url.searchParams.get('identity_only')).toBe('true');
  });
});
