import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import CheckinCenterPage from './CheckinCenterPage';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (text: string, vars?: Record<string, unknown>) => (vars
      ? text.replace(/\{\{(\w+)\}\}/g, (match, key: string) => (key in vars ? String(vars[key]) : match))
      : text),
    i18n: { language: 'zh' },
  }),
}));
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
    if (path === '/api/plugins/checkins/schedules') return reply({ mode: 'admin_upstream_checkin_platform_schedules', customer_checkin_separate: true, schedules: [] });
    if (path.startsWith('/api/plugins/checkins/accounts/')) return reply({ account: account(idA, 'fixture'), history: [] });
    throw new Error('unexpected ' + path);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
};

const mount = (entry = '/channels/checkins') => render(<MemoryRouter initialEntries={[entry]}><Routes>
  <Route path="/channels/checkins" element={<CheckinCenterPage />} />
</Routes></MemoryRouter>);

describe('checkin center page (A2A 1:1, AIGX real data)', () => {
  it('renders four tabs (all enabled), stats bar, and a provider rail grouped by plugin without writing', async () => {
    const fetch = stub(indexData([account(idA, 'alpha'), account(idB, 'beta')]));
    mount();
    expect(await screen.findByRole('button', { name: /全部提供商/ })).toBeTruthy();
    const rail = screen.getByRole('complementary');
    expect(within(rail).getByRole('button', { name: /alpha/ })).toBeTruthy();
    expect(within(rail).getByRole('button', { name: /beta/ })).toBeTruthy();
    const tabs = screen.getByRole('tablist');
    expect(within(tabs).getByRole('tab', { name: '定时签到' })).toBeTruthy();
    // 定时补签 is now a real (enabled) reconcile tab, not a dead disabled tab
    expect((within(tabs).getByRole('tab', { name: '定时补签' }) as HTMLButtonElement).disabled).toBe(false);
    expect(within(tabs).getByRole('tab', { name: '签到记录' })).toBeTruthy();
    for (const call of fetch.mock.calls) expect(call[1]?.method ?? 'GET').toBe('GET');
    expect(screen.getByRole('link', { name: new RegExp(idA) })).toBeTruthy();
    expect(screen.getByRole('link', { name: new RegExp(idB) })).toBeTruthy();
  });

  it('renders the page-level degradation note rather than fake benefit panels', async () => {
    stub(indexData([account(idA, 'alpha')]));
    mount();
    expect(await screen.findByText(/新手福利、活动福利、成长任务/)).toBeTruthy();
    // none of the 5 unavailable A2A panels are rendered
    expect(screen.queryByText('新手福利')).toBeNull();
    expect(screen.queryByText('活动福利')).toBeNull();
    expect(screen.queryByText('成长任务')).toBeNull();
  });

  it('shows a guidance empty state and a link to the accounts page when no accounts exist', async () => {
    stub(indexData([]));
    mount();
    expect(await screen.findByText('还没有可签到的账号')).toBeTruthy();
    const link = screen.getByRole('link', { name: '前往账号页' });
    expect(link.getAttribute('href')).toBe('/channels?tab=provider-accounts');
  });

  it('filters accounts by a selected plugin in the rail and switches to the schedule tab', async () => {
    stub(indexData([account(idA, 'alpha'), account(idB, 'beta')]));
    mount();
    const rail = await screen.findByRole('complementary');
    fireEvent.click(within(rail).getByRole('button', { name: /alpha/ }));
    expect(within(rail).getByRole('button', { name: /alpha/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('link', { name: new RegExp(idB) })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: '定时签到' }));
    expect(await screen.findByText('暂无已开启定时签到的账号')).toBeTruthy();
  });

  it('opens the account detail (with verify) when drilling into an account', async () => {
    stub(indexData([account(idA, 'alpha')]));
    mount('/channels/checkins?account=' + idA);
    expect(await screen.findByText(/^签到历史/)).toBeTruthy();
  });

  it('renders a pinned async batch view instead of the center when ?batch= is set', async () => {
    stub(indexData([account(idA, 'alpha')]));
    mount('/channels/checkins?batch=batch-1');
    expect(await screen.findByRole('heading', { name: '异步批量签到' })).toBeTruthy();
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('links every tab to its matching role="tabpanel" via ck-tab ids', async () => {
    stub(indexData([account(idA, 'alpha')]));
    mount();
    const tabs = await screen.findAllByRole('tab');
    expect(tabs).toHaveLength(4);
    for (const tab of tabs) {
      const panelId = tab.getAttribute('aria-controls');
      expect(panelId).toMatch(/^ck-tab-panel-/);
      const panel = document.getElementById(panelId!);
      expect(panel?.getAttribute('role')).toBe('tabpanel');
      expect(panel?.getAttribute('aria-labelledby')).toBe(tab.id);
    }
  });

  it('unifies ProviderRail doneCount, AutoBadge platform count, and Stats/MakeupTab reconcile count', async () => {
    const idC = '00000000-0000-4000-8000-000000000003';
    const idD = '00000000-0000-4000-8000-000000000004';
    const idE = '00000000-0000-4000-8000-000000000005';
    const idF = '00000000-0000-4000-8000-000000000006';
    const occ = (status: string, verification: null | { outcome: string; at_utc_ms: number } = null) => ({
      occurrence_day: '2026-12-23', due_utc_ms: 1_800_000_000_000, trigger: 'manual',
      status, claimed_utc_ms: 1_800_000_000_000, started_utc_ms: 1_800_000_000_000,
      finished_utc_ms: null, verification,
    });
    const enabledPlan = { cron: '0 8 * * *', timezone: 'Asia/Shanghai', auto_enabled: true, revision: 1, exists: true, updated_utc_ms: 1 };
    const rows = [
      // alpha: 2 active supported enabled accounts not done => counts as 1 pending platform
      account(idA, 'alpha', { plan: enabledPlan, latest: occ('indeterminate') }),
      account(idB, 'alpha', { plan: enabledPlan, latest: occ('started') }),
      // alpha: revoked with confirmed latest => must NOT inflate doneCount
      account(idC, 'alpha', { account_active: false, latest: occ('confirmed') }),
      // beta: enabled but verified checked_in => counts as done, NOT pending platform
      account(idD, 'beta', { plan: enabledPlan, latest: occ('indeterminate', { outcome: 'checked_in', at_utc_ms: 1 }) }),
      // beta: confirmed + not_checked_in => derived 'done', NOT in reconcile list
      account(idE, 'beta', { latest: occ('confirmed', { outcome: 'not_checked_in', at_utc_ms: 1 }) }),
      // gamma: unsupported with captcha => NOT in reconcile list
      account(idF, 'gamma', { capability: { state: 'unsupported', reason: 'provider_declares_no_checkin', method: null }, latest: occ('captcha') }),
    ];
    stub(indexData(rows));
    mount();
    const rail = await screen.findByRole('complementary');
    expect(within(rail).getByRole('button', { name: /alpha/ }).textContent).toContain('0/3');
    expect(within(rail).getByRole('button', { name: /beta/ }).textContent).toContain('2/2');
    // AutoBadge counts distinct platforms (alpha only), not accounts
    expect(screen.getByText('还有 1 个平台未执行')).toBeTruthy();
    // Stats 待核对 = 1 (idA only)
    const manualCell = screen.getByRole('button', { name: /待核对/ });
    expect(manualCell.textContent).toContain('1');
    fireEvent.click(manualCell);
    const makeupPanel = document.getElementById('ck-tab-panel-makeup')!;
    expect(within(makeupPanel).getByText('1 个账号待核对')).toBeTruthy();
    expect(within(makeupPanel).getByRole('link', { name: new RegExp(idA) }).getAttribute('href')).toBe(
      `/channels/checkins?tab=makeup&account=${idA}`,
    );
    expect(within(makeupPanel).queryByRole('link', { name: new RegExp(idB) })).toBeNull();
    expect(within(makeupPanel).queryByRole('link', { name: new RegExp(idE) })).toBeNull();
    expect(within(makeupPanel).queryByRole('link', { name: new RegExp(idF) })).toBeNull();
  });

  it('refreshes the index after a manual check-in in detail view without losing the status notice', async () => {
    let indexFetches = 0;
    let done = false;
    const confirmed = {
      occurrence_day: '2026-12-23', due_utc_ms: 1_800_000_000_000, trigger: 'manual',
      status: 'confirmed', claimed_utc_ms: 1_800_000_000_000, started_utc_ms: 1_800_000_000_000,
      finished_utc_ms: 1_800_000_000_500, verification: null,
    };
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/plugins/checkins') {
        indexFetches += 1;
        return reply(indexData([account(idA, 'alpha', { latest: done ? confirmed : null })]));
      }
      if (path === '/api/plugins/checkins/history') return reply({ events: [], next_cursor: null, retained_per_account: 50 });
      if (path === '/api/plugins/checkins/schedules') return reply({ mode: 'admin_upstream_checkin_platform_schedules', customer_checkin_separate: true, schedules: [] });
      if (path.endsWith('/run')) {
        done = true;
        return reply({
          account_id: idA, outcome: 'confirmed', checked_in: true, reason: null,
          capability: account(idA, 'alpha').capability, plan: account(idA, 'alpha').plan, occurrence: confirmed,
        });
      }
      if (path.startsWith('/api/plugins/checkins/accounts/')) {
        return reply({ account: account(idA, 'alpha', { latest: done ? confirmed : null }), history: [] });
      }
      throw new Error('unexpected ' + path);
    }));
    mount('/channels/checkins?account=' + idA);
    const runBtn = await screen.findByRole('button', { name: '手动签到' });
    const before = indexFetches;
    fireEvent.click(runBtn);
    expect(await screen.findByText('已确认签到成功。')).toBeTruthy();
    await vi.waitFor(() => expect(indexFetches).toBeGreaterThan(before));
    // Notice survives index refresh because detail view is not remounted
    expect(screen.getByText('已确认签到成功。')).toBeTruthy();
  });

  it('offers a reset filters action in CenterTab empty state and preserves plugin in drill-down links', async () => {
    stub(indexData([account(idA, 'alpha'), account(idB, 'beta')]));
    mount('/channels/checkins?plugin=alpha');
    const search = await screen.findByLabelText('按账号或插件搜索');
    fireEvent.change(search, { target: { value: 'no-match' } });
    expect(screen.getByText('没有匹配的上游账号。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重置筛选' }));
    expect(await screen.findByRole('link', { name: new RegExp(idA) })).toBeTruthy();
    expect(screen.getByRole('link', { name: new RegExp(idA) }).getAttribute('href')).toBe(
      `/channels/checkins?plugin=alpha&account=${idA}`,
    );
  });
});
