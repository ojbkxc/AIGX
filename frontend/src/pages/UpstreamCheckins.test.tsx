import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import UpstreamCheckins from './UpstreamCheckins';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (text: string) => text }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const id = '00000000-0000-4000-8000-000000000001';
const row = {
  account_id: id, account_revision: 1, account_active: true, plugin_id: 'fixture', plugin_version: '1',
  package_digest: 'a'.repeat(64), capability: { state: 'supported', reason: 'provider_declares_checkin', method: 'checkin.claim' },
  plan: { cron: '0 8 * * *', timezone: 'Asia/Shanghai', auto_enabled: false, revision: 0, exists: false, updated_utc_ms: null },
  latest: null, history_count: 0,
};
const mount = (entry: string) => render(<MemoryRouter initialEntries={[entry]}><Routes>
  <Route path="/channels/checkins" element={<UpstreamCheckins />} />
</Routes></MemoryRouter>);
describe('upstream check-in workspace', () => {
  it('opens the selected account from the index without claiming or enabling anything', async () => {
    const fetch = vi.fn(async (path: string, init: RequestInit) => {
      expect(init.method).toBe('GET');
      const data = path === '/api/plugins/checkins' ? {
        mode: 'admin_upstream_checkin', accounts: [row], host_available: false, customer_checkin_separate: true,
      } : path === '/api/plugins/checkins/accounts/' + id ? {account: row, history: []} : null;
      expect(data).not.toBeNull();
      return { ok: true, status: 200, json: async () => ({ success: true, data }) };
    });
    vi.stubGlobal('fetch', fetch);
    mount('/channels/checkins');
    const link = await screen.findByRole('link', {name: /fixture/});
    expect(link.getAttribute('href')).toBe('/channels/checkins?account=' + id);
    fireEvent.click(link);
    expect((await screen.findByRole('button', { name: '手动签到' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/^签到历史/)).toBeTruthy();
  });
  it('filters the latest occurrence and searches accounts without writing or refetching', async () => {
    const fetch = vi.fn(async () => ({
      ok: true, status: 200, json: async () => ({ success: true, data: {
        mode: 'admin_upstream_checkin', accounts: [row], host_available: false, customer_checkin_separate: true,
      } }),
    }));
    vi.stubGlobal('fetch', fetch);
    mount('/channels/checkins');
    await screen.findByRole('link', { name: /fixture/ });
    fireEvent.change(screen.getByLabelText('最近一次签到状态'), { target: { value: 'confirmed' } });
    expect(screen.getByText('没有匹配的上游账号。')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('最近一次签到状态'), { target: { value: 'none' } });
    expect(screen.getByRole('link', { name: /fixture/ })).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'other-plugin' } });
    expect(screen.queryByRole('link', { name: /fixture/ })).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('never treats an unavailable index as an empty account list', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok:false, status:503, json:async () => ({}) })));
    mount('/channels/checkins');
    expect((await screen.findByRole('alert')).textContent).toBe('无法读取上游签到状态。');
    expect(screen.queryByText('暂无上游签到账号。')).toBeNull();
  });
});
