import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  latest: null, history_count: 0, calendar_window: null,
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
  it('shows saved schedules without displaying templates as plans or enabling anything', async () => {
    const saved = { ...row, account_id: id.slice(0,-1) + '2', plan: { ...row.plan, exists: true, cron: '15 9 * * *' } };
    const fetch = vi.fn(async (path: string, init: RequestInit) => {
      expect(init.method).toBe('GET');
      const data = path === '/api/plugins/checkins' ? { mode: 'admin_upstream_checkin',
        accounts: [row, saved], host_available: false, customer_checkin_separate: true } : { account: saved, history: [] };
      return { ok: true, status: 200, json: async () => ({ success: true, data }) };
    });
    vi.stubGlobal('fetch', fetch);
    mount('/channels/checkins');
    fireEvent.click(await screen.findByRole('link', { name: '签到计划' }));
    expect(await screen.findByText('未配置')).toBeTruthy();
    expect(screen.queryByText(row.plan.cron)).toBeNull();
    expect(screen.getByText(saved.plan.cron)).toBeTruthy();
    expect(screen.getByText('自动签到关闭')).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('link', { name: new RegExp(saved.account_id) }));
    expect((await screen.findByText('高级设置')).closest('details')?.open).toBe(true);
    expect(screen.getByRole('link', { name: '签到计划' }).getAttribute('href')).toBe('/channels/checkins?tab=plans');
  });
  it('uses the existing calendar projection and does not mistake unknown schedules for disabled', async () => {
    const calendar = { schema: 1, enabled: true, timezone: 'Asia/Shanghai',
      window: { start_minute: 480, end_minute: 540 },
      next: { local_date: '2026-12-20', at_utc_ms: 1797724800000 } };
    const accounts = [
      { ...row, plugin_id: 'window-on', calendar_window: calendar },
      { ...row, account_id: id.slice(0, -1) + '2', plugin_id: 'window-off',
        calendar_window: { ...calendar, enabled: false, next: null } },
      { ...row, account_id: id.slice(0, -1) + '3', plugin_id: 'unknown-plan', calendar_window: undefined },
      { ...row, account_id: id.slice(0, -1) + '4', plugin_id: 'invalid-plan',
        calendar_window: { ...calendar, window: { start_minute: 5000, end_minute: 5001 } } },
    ];
    const fetch = vi.fn(async (_path: string, init: RequestInit) => {
      expect(init.method).toBe('GET');
      return { ok: true, status: 200, json: async () => ({ success: true, data: {
        mode: 'admin_upstream_checkin', accounts, host_available: false, customer_checkin_separate: true,
      } }) };
    });
    vi.stubGlobal('fetch', fetch);
    mount('/channels/checkins');
    expect(await screen.findByText('每日签到时段已开启')).toBeTruthy();
    expect(screen.getByText('每日签到时段未启用。')).toBeTruthy();
    expect(screen.getAllByText('签到计划状态未知')).toHaveLength(2);
    expect(screen.getByText('运行器未就绪：不会执行签到')).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: '签到计划' }));
    expect(screen.getByText('每日签到时段已开启')).toBeTruthy();
    expect(screen.queryByText('自动签到关闭')).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('opens a separate history view and queries records only on explicit submit', async () => {
    const fetch = vi.fn(async (path: string, init: RequestInit) => {
      expect(init.method).toBe('GET');
      const data = path.startsWith('/api/plugins/checkins/history?') ?
        { events: [], next_cursor: null, retained_per_account: 200 } :
        { mode: 'admin_upstream_checkin', accounts: [], host_available: true, customer_checkin_separate: true };
      return { ok: true, status: 200, json: async () => ({ success: true, data }) };
    });
    vi.stubGlobal('fetch', fetch);
    mount('/channels/checkins?tab=history');
    const query = await screen.findByRole('button', { name: '查询签到记录' });
    expect(screen.getByRole('link', { name: '签到记录' }).getAttribute('aria-current')).toBe('page');
    expect(screen.queryByRole('button', { name: '批量签到' })).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(query);
    expect(await screen.findByText('筛选范围内没有已保留的签到记录。')).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('filters by plugin without silently submitting hidden batch selections', async () => {
    const other = { ...row, plugin_id: 'other-plugin', account_id: '00000000-0000-4000-8000-000000000002' };
    const fetch = vi.fn(async (_path: string, init: RequestInit) => {
      expect(init.method).toBe('GET');
      const data = { mode: 'admin_upstream_checkin', accounts: [row, other], host_available: true, customer_checkin_separate: true };
      return { ok: true, status: 200, json: async () => ({ success: true, data }) };
    });
    vi.stubGlobal('fetch', fetch);
    mount('/channels/checkins');
    fireEvent.click(await screen.findByRole('button', { name: '批量签到' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择账号 ' + id }));
    fireEvent.change(screen.getByLabelText('按插件筛选'), { target: { value: 'other-plugin' } });
    expect(screen.queryByRole('link', { name: /fixture/ })).toBeNull();
    expect(screen.getByRole('link', { name: /other-plugin/ })).toBeTruthy();
    const button = screen.getByRole('button', { name: '预检所选账号' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '清空选择' }));
    expect(screen.queryByText(/筛选隐藏了部分已选账号/)).toBeNull();
  });

  it('never treats an unavailable index as an empty account list', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok:false, status:503, json:async () => ({}) })));
    mount('/channels/checkins');
    expect((await screen.findByRole('alert')).textContent).toBe('无法读取上游签到状态。');
    expect(screen.queryByText('暂无上游签到账号。')).toBeNull();
  });

  const occurrence = (status: string, verification: string | null = null) => ({
    occurrence_day: '2026-12-19', due_utc_ms: 1, trigger: 'manual', status,
    claimed_utc_ms: 1, started_utc_ms: null, finished_utc_ms: null,
    verification: verification ? { outcome: verification, at_utc_ms: 2 } : null,
  });
  const account = (index: number, overrides: Record<string, unknown> = {}) => ({
    ...row,
    account_id: id.slice(0, -1) + String(index),
    plugin_id: 'plugin-' + index,
    ...overrides,
  });

  it('shows one derived status per account and offers a real manual filter without writing', async () => {
    const rows = [
      account(1, { latest: occurrence('confirmed') }),
      account(2, { latest: occurrence('started') }),
      account(3, { latest: occurrence('indeterminate', 'unknown') }),
      account(4, { latest: occurrence('rejected') }),
      account(5, { latest: null }),
      account(6, { account_active: false, latest: occurrence('confirmed') }),
      account(7, { capability: { state: 'unsupported', reason: 'provider_declares_no_checkin', method: null }, latest: occurrence('confirmed') }),
    ];
    const fetch = vi.fn(async (_path: string, init: RequestInit) => {
      expect(init.method).toBe('GET');
      return { ok: true, status: 200, json: async () => ({ success: true, data: {
        mode: 'admin_upstream_checkin', accounts: rows, host_available: true, customer_checkin_separate: true,
      } }) };
    });
    vi.stubGlobal('fetch', fetch);
    mount('/channels/checkins');
    await screen.findByRole('link', { name: /plugin-1/ });
    expect(document.getElementById('batch-progress')).toBeTruthy();
    const text = (name: RegExp) => screen.getByRole('link', { name }).closest('li')?.textContent ?? '';
    expect(text(/plugin-1/)).toContain('已签');
    expect(text(/plugin-2/)).toContain('处理中');
    expect(text(/plugin-3/)).toContain('待人工处理');
    expect(text(/plugin-3/)).toContain('结果待核对，需人工核对，不自动补签');
    expect(text(/plugin-4/)).toContain('失败');
    expect(text(/plugin-5/)).toContain('待签');
    expect(text(/plugin-6/)).toContain('已撤销');
    expect(text(/plugin-6/)).not.toContain('已签');
    expect(text(/plugin-7/)).toContain('不适用');
    expect(text(/plugin-7/)).not.toContain('已签');
    expect(text(/plugin-7/)).not.toContain('已确认签到成功');
    fireEvent.change(screen.getByLabelText('签到处理状态'), { target: { value: 'manual' } });
    expect(screen.getByRole('link', { name: /plugin-3/ })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /plugin-1/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /plugin-4/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('签到处理状态'), { target: { value: 'unsupported' } });
    expect(screen.getByRole('link', { name: /plugin-7/ })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /plugin-3/ })).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('shows derived status on detail and links back to the batch progress and overview', async () => {
    const manual = account(3, { latest: occurrence('indeterminate', 'unknown') });
    const fetch = vi.fn(async (path: string, init: RequestInit) => {
      expect(init.method).toBe('GET');
      const data = path === '/api/plugins/checkins' ? {
        mode: 'admin_upstream_checkin', accounts: [manual], host_available: true, customer_checkin_separate: true,
      } : path === '/api/plugins/checkins/accounts/' + manual.account_id ? { account: manual, history: [] } : null;
      expect(data).not.toBeNull();
      return { ok: true, status: 200, json: async () => ({ success: true, data }) };
    });
    vi.stubGlobal('fetch', fetch);
    mount('/channels/checkins?account=' + manual.account_id + '&batch=batch-123');
    await waitFor(() => expect(document.querySelector('[data-checkin-status="manual"]')).toBeTruthy());
    const status = document.querySelector('[data-checkin-status="manual"]') as HTMLElement;
    expect(status.textContent).toContain('待人工处理');
    expect(status.textContent).toContain('结果待核对，需人工核对，不自动补签');
    expect(screen.getByRole('link', { name: '返回上游签到总览' }).getAttribute('href')).toBe('/channels/checkins');
    expect(screen.getByRole('link', { name: '返回批次进度' }).getAttribute('href')).toBe('/channels/checkins#batch-progress');
    expect(screen.getByRole('link', { name: '返回批次 {{id}}' }).getAttribute('href'))
      .toBe('/channels/checkins?batch=batch-123#batch-progress');
    expect(screen.queryByRole('button', { name: '继续执行' })).toBeNull();
    expect(fetch.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true);
  });
});
