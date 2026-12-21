import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import CheckinCenterPage from './CheckinCenterPage';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (text: string) => text }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const idA = '00000000-0000-4000-8000-000000000001';
const idB = '00000000-0000-4000-8000-000000000002';
const account = (account_id: string, plugin_id: string, override: Record<string, unknown> = {}) => ({
  account_id, account_revision: 1, account_active: true, plugin_id, plugin_version: '1',
  package_digest: 'a'.repeat(64), capability: { state: 'supported', reason: 'provider_declares_checkin', method: 'checkin.claim' },
  plan: { cron: '0 8 * * *', timezone: 'Asia/Shanghai', auto_enabled: false, revision: 0, exists: false, updated_utc_ms: null },
  latest: null, history_count: 0, calendar_window: null, ...override,
});
const indexData = (accounts: unknown[]) => ({
  mode: 'admin_upstream_checkin', accounts, host_available: true, customer_checkin_separate: true,
});
const reply = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });

const stub = (data: unknown) => {
  const fetch = vi.fn(async (...args: [string, RequestInit?]) => {
    const path = args[0];
    if (path === '/api/plugins/checkins') return reply(data);
    if (path === '/api/plugins/checkins/history') return reply({ events: [], next_cursor: null, retained_per_account: 50 });
    if (path.startsWith('/api/plugins/checkins/accounts/')) return reply({ account: account(idA, 'fixture'), history: [] });
    throw new Error('unexpected ' + path);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
};

const mount = (entry = '/channels/checkins') => render(<MemoryRouter initialEntries={[entry]}><Routes>
  <Route path="/channels/checkins" element={<CheckinCenterPage />} />
</Routes></MemoryRouter>);

describe('checkin center page', () => {
  it('renders the four tabs and a provider rail grouped by plugin without writing', async () => {
    const fetch = stub(indexData([account(idA, 'alpha'), account(idB, 'beta')]));
    mount();
    expect(await screen.findByRole('button', { name: /全部插件/ })).toBeTruthy();
    const rail = screen.getByRole('navigation', { name: '按插件筛选' });
    expect(within(rail).getByRole('button', { name: /alpha/ })).toBeTruthy();
    expect(within(rail).getByRole('button', { name: /beta/ })).toBeTruthy();
    const tabs = screen.getByRole('tablist');
    expect(within(tabs).getByRole('tab', { name: '定时签到' })).toBeTruthy();
    expect((within(tabs).getByRole('tab', { name: '定时补签' }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(tabs).getByRole('tab', { name: '签到记录' })).toBeTruthy();
    for (const call of fetch.mock.calls) expect(call[1]?.method ?? 'GET').toBe('GET');
    // every account is listed on the center tab
    expect(screen.getByRole('link', { name: new RegExp(idA) })).toBeTruthy();
    expect(screen.getByRole('link', { name: new RegExp(idB) })).toBeTruthy();
  });

  it('shows a guidance empty state and a link to the accounts page when no accounts exist', async () => {
    stub(indexData([]));
    mount();
    expect(await screen.findByText('暂无上游签到账号')).toBeTruthy();
    const link = screen.getByRole('link', { name: '前往账号页' });
    expect(link.getAttribute('href')).toBe('/channels?tab=provider-accounts');
  });

  it('filters accounts by a selected plugin in the rail and opens the schedule tab', async () => {
    stub(indexData([account(idA, 'alpha'), account(idB, 'beta')]));
    mount();
    const rail = await screen.findByRole('navigation', { name: '按插件筛选' });
    fireEvent.click(within(rail).getByRole('button', { name: /alpha/ }));
    expect(within(rail).getByRole('button', { name: /alpha/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('link', { name: new RegExp(idB) })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: '定时签到' }));
    expect(await screen.findByText('暂无已开启定时签到的账号')).toBeTruthy();
  });

  it.each(['history', 'records'])('restores the records tab and plugin filter from a %s detail link', async tab => {
    const fetch = stub(indexData([account(idA, 'alpha'), account(idB, 'beta')]));
    mount(`/channels/checkins?tab=${tab}&plugin=alpha&account=${idA}`);
    const heading = await screen.findByRole('heading', { name: new RegExp(idA) });
    expect(document.activeElement).toBe(heading);
    const back = screen.getByRole('link', { name: '返回签到记录' });
    expect(back.getAttribute('href')).toBe('/channels/checkins?tab=records&plugin=alpha');
    fireEvent.click(back);
    expect(await screen.findByRole('region', { name: '跨账号签到历史' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /alpha/ }).getAttribute('aria-pressed')).toBe('true');
    expect(fetch.mock.calls.filter(([url]) => url === '/api/plugins/checkins')).toHaveLength(1);
    expect(fetch.mock.calls.every(([, options]) => (options?.method ?? 'GET') === 'GET')).toBe(true);
  });

  it('renders a pinned async batch view instead of the center when ?batch= is set', async () => {
    stub(indexData([account(idA, 'alpha')]));
    mount('/channels/checkins?batch=batch-1');
    expect(await screen.findByRole('heading', { name: '异步批量签到' })).toBeTruthy();
    expect(screen.queryByRole('tablist')).toBeNull();
  });
});
