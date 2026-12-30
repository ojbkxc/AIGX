import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import CheckinCenterPage from './CheckinCenterPage';
import { useCheckinIndex } from './types';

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
  today: { day: (override.latest as { occurrence_day?: string } | null)?.occurrence_day ?? '2026-12-23', occurrence: override.latest ?? null }, latest: null, history_count: 0, calendar_window: null, ...override,
});
const indexData = (accounts: unknown[]) => ({
  mode: 'admin_upstream_checkin', accounts, host_available: true, customer_checkin_separate: true,
});
const reply = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });

const stub = (data: unknown) => {
  const fetch = vi.fn(async (...args: [string, RequestInit?]) => {
    const path = args[0];
    if (path === '/api/plugins/checkins') return reply(data);
    if (path === '/api/plugins/checkins/history' || path.startsWith('/api/plugins/checkins/history?')) return reply({ events: [], next_cursor: null, retained_per_account: 50 });
    if (path === '/api/plugins/checkins/schedules') return reply({ mode: 'admin_upstream_checkin_platform_schedules', customer_checkin_separate: true, schedules: [] });
    if (path === '/api/plugins/checkins/vouchers/active') return reply({ active: false });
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
  it('lets a slow index read finish across poll ticks, but a manual refresh supersedes it', async () => {
    vi.useFakeTimers();
    try {
      const fetch = stub(indexData([account(idB, 'beta')]));
      let resolve!: (value: ReturnType<typeof reply>) => void;
      fetch.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
      const { result, unmount } = renderHook(() => useCheckinIndex());
      await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(false);
      await act(async () => { result.current.reload(); });
      expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
      await act(async () => { resolve(reply(indexData([account(idA, 'alpha')]))); });
      expect(result.current.index?.accounts[0].account_id).toBe(idB);
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(fetch).toHaveBeenCalledTimes(3);
      unmount();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('only reads platform schedules while their tab is visible', async () => {
    const fetch = stub(indexData([account(idA, 'alpha')]));
    const schedules = () => fetch.mock.calls.filter(([path]) => path === '/api/plugins/checkins/schedules');
    await act(async () => { mount(); });
    expect(screen.getByRole('complementary')).toBeTruthy();
    expect(schedules()).toHaveLength(0);
    fireEvent.click(screen.getByRole('tab', { name: '定时签到' }));
    expect(schedules()).toHaveLength(1);
    fireEvent.click(screen.getByRole('tab', { name: '签到记录' }));
    expect(schedules()[0][1]?.signal?.aborted).toBe(true);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '刷新' })); });
    expect(schedules()).toHaveLength(1);
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: '定时签到' })); });
    expect(schedules()).toHaveLength(2);
  });

  it('drops a malformed index and closes a verification dialog if the index goes stale', async () => {
    const latest = { occurrence_day: '2026-12-23', due_utc_ms: 1, trigger: 'manual', status: 'indeterminate',
      claimed_utc_ms: 1, started_utc_ms: 1, finished_utc_ms: null, verification: null };
    const fetch = stub(indexData([account(idA, 'alpha', { latest })]));
    mount('/channels/checkins?tab=makeup');
    const open = await screen.findByRole('button', { name: '核对（不补签）' });
    const refresh = screen.getByRole('button', { name: '刷新' });
    fireEvent.click(open);
    expect(screen.getByRole('dialog')).toBeTruthy();
    fetch.mockRejectedValueOnce(new TypeError('offline'));
    await act(async () => { fireEvent.click(refresh); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('刷新失败，显示上次数据')).toBeTruthy();
    fetch.mockResolvedValueOnce(reply({ accounts: [] }));
    await act(async () => { fireEvent.click(refresh); });
    expect(screen.getByText('无法读取上游签到状态。')).toBeTruthy();
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it('retains the filter during an outage, disables stale controls and clears data on access loss', async () => {
    const fetch = stub(indexData([account(idA, 'alpha')]));
    mount('/channels/checkins?tab=records');
    const search = await screen.findByRole('searchbox', { name: /搜索保留记录/ });
    fireEvent.change(search, { target: { value: 'draft' } });
    const refresh = async () => act(async () => { fireEvent.click(screen.getByRole('button', { name: '刷新' })); });
    fetch.mockRejectedValueOnce(new TypeError('offline'));
    await refresh();
    expect(screen.getByText('刷新失败，显示上次数据')).toBeTruthy();
    expect(screen.getByDisplayValue('draft').matches(':disabled')).toBe(true);
    fetch.mockResolvedValueOnce({ ...reply(null), ok: false, status: 503 });
    await refresh();
    expect(screen.getByDisplayValue('draft').matches(':disabled')).toBe(true);
    await refresh();
    expect(screen.queryByText('刷新失败，显示上次数据')).toBeNull();
    expect(screen.getByDisplayValue('draft').matches(':disabled')).toBe(false);
    fetch.mockResolvedValueOnce({ ...reply(null), ok: false, status: 403 });
    await refresh();
    expect(screen.getByText('无法读取上游签到状态。')).toBeTruthy();
    expect(screen.queryByDisplayValue('draft')).toBeNull();
    expect(screen.queryByRole('complementary')).toBeNull();
  });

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

  it('keeps registry-only providers scoped when querying history', async () => {
    const fetch = stub({ ...indexData([account(idA, 'alpha')]), registry_accounts: [{
      provider_account_id: idB, tenant_id: 'local', provider: 'beta', plugin_id: 'beta', label: null,
      generation: 1, revision: 1, status: 'pending_login', binding_state: 'unlinked', checkin_account_id: null,
    }] });
    mount('/channels/checkins?tab=records&plugin=beta');
    const plugin = await screen.findByRole('combobox', { name: '插件' }) as HTMLSelectElement;
    expect(plugin.value).toBe('beta');
    fireEvent.click(screen.getByRole('button', { name: '查询签到记录' }));
    expect(await screen.findByText('筛选范围内没有已保留的签到记录。')).toBeTruthy();
    expect(fetch.mock.calls.some(([url]) => url.startsWith('/api/plugins/checkins/history?') &&
      new URL(url, 'http://test').searchParams.get('plugin_id') === 'beta')).toBe(true);
  });

  it('opens the record’s actual plugin after a local filter override and restores the original rail and results', async () => {
    const rows = [account(idA, 'alpha'), account(idB, 'beta')];
    const fetch = vi.fn(async (path: string) => {
      if (path === '/api/plugins/checkins') return reply(indexData(rows));
      if (path.startsWith('/api/plugins/checkins/history?')) return reply({ events: [{
        account_id: idB, current_plugin_id: 'beta',
        event: { seq: 1, at_utc_ms: 1, trigger: 'manual', occurrence_day: null, outcome: 'confirmed' },
      }], next_cursor: null, retained_per_account: 50 });
      if (path === '/api/plugins/checkins/accounts/' + idB) return reply({ account: rows[1], history: [] });
      if (path === '/api/plugins/checkins/schedules') return reply({ mode: 'admin_upstream_checkin_platform_schedules', customer_checkin_separate: true, schedules: [] });
      throw new Error('unexpected ' + path);
    });
    vi.stubGlobal('fetch', fetch);
    mount('/channels/checkins?tab=records&plugin=alpha');
    const select = await screen.findByLabelText('插件') as HTMLSelectElement;
    const records = within(select.closest('section')!);
    fireEvent.change(select, { target: { value: 'beta' } });
    fireEvent.click(records.getByText('查询签到记录'));
    fireEvent.click(await records.findByText('beta · ' + idB, { selector: 'a' }));
    const back = await screen.findByText('返回签到记录', { selector: 'a' });
    expect(back.closest('.ck-task-panel')?.querySelector('h2')?.textContent).toContain('beta · ' + idB);
    fireEvent.click(back);
    expect(select.value).toBe('beta');
    expect(screen.getByText('alpha', { selector: '.ck-provider-name' }).closest('button')?.getAttribute('aria-pressed')).toBe('true');
    expect(records.getByText('beta · ' + idB, { selector: 'a' })).toBeTruthy();
  });

  it('shows a recovery link instead of unrelated controls on a stale account detail link', async () => {
    const fetch = stub(indexData([account(idA, 'alpha')]));
    mount('/channels/checkins?tab=records&plugin=alpha&account=' + idB);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('未找到该上游账号。');
    expect(within(alert).getByRole('link', { name: '返回签到记录' }).getAttribute('href')).toBe('/channels/checkins?tab=records&plugin=alpha');
    expect(screen.queryByRole('button', { name: '清空全部' })).toBeNull();
    expect(fetch.mock.calls.some(([url]) => url.includes('/accounts/'))).toBe(false);
  });

  it('does not count nonparticipating accounts as pending automatic execution', async () => {
    const plan = { cron: '0 8 * * *', timezone: 'UTC', auto_enabled: true, revision: 1, exists: true, updated_utc_ms: 1 };
    stub(indexData([account(idA, 'alpha', { plan, checkin_enabled: false })]));
    mount();
    await screen.findByRole('complementary');
    expect(screen.queryByText('还有 1 个平台未执行')).toBeNull();
    expect(screen.getByText('自动执行已暂停')).toBeTruthy();
  });

  it('matches the latest result even when it precedes today, without treating it as signed today', async () => {
    const old = { occurrence_day: '2026-12-23', due_utc_ms: 1, trigger: 'manual',
      status: 'confirmed', claimed_utc_ms: 1, started_utc_ms: null, finished_utc_ms: null, verification: null };
    stub(indexData([account(idA, 'alpha', { latest: old, today: { day: '2026-12-24', occurrence: null } }), account(idB, 'beta')]));
    mount();
    const select = await screen.findByRole('combobox', { name: '最近一次签到状态' });
    fireEvent.change(select, { target: { value: 'confirmed' } });
    expect(screen.getByRole('link', { name: new RegExp(idA) })).toBeTruthy();
    expect(screen.queryByRole('link', { name: new RegExp(idB) })).toBeNull();
    expect(screen.getByRole('button', { name: '已签到 0' })).toBeTruthy();
    fireEvent.change(select, { target: { value: 'none' } });
    expect(screen.queryByRole('link', { name: new RegExp(idA) })).toBeNull();
    expect(screen.getByRole('link', { name: new RegExp(idB) })).toBeTruthy();
  });

  it('opens the account detail (with verify) when drilling into an account', async () => {
    stub(indexData([account(idA, 'alpha')]));
    mount('/channels/checkins?account=' + idA);
    expect(await screen.findByText(/^签到历史/)).toBeTruthy();
  });

  it('opens the enrolled account from an async batch manual handoff without redirecting to other accounts', async () => {
    const occurrence = { occurrence_day: '2026-12-23', due_utc_ms: 1, trigger: 'manual',
      status: 'indeterminate', claimed_utc_ms: 1, started_utc_ms: 1, finished_utc_ms: null, verification: null };
    const manual = account(idA, 'fixture', { latest: occurrence });
    const fetch = vi.fn(async (path: string) => {
      if (path === '/api/plugins/checkins') return reply(indexData([manual, account(idB, 'other')]));
      if (path === '/api/plugins/checkins/accounts/' + idA) return reply({ account: manual, history: [] });
      if (path === '/api/plugins/checkins/schedules') return reply({ mode: 'admin_upstream_checkin_platform_schedules', customer_checkin_separate: true, schedules: [] });
      throw new Error('unexpected ' + path);
    });
    vi.stubGlobal('fetch', fetch);
    mount('/channels/checkins?account=' + idA + '&batch=batch-1');
    expect(await screen.findByText('待人工处理', { selector: '[data-checkin-status] *' })).toBeTruthy();
    expect(screen.getByRole('link', { name: '返回签到中心' }).getAttribute('href')).toBe('/channels/checkins');
    expect(fetch.mock.calls.filter(([url]) => url.includes('/accounts/')).map(([url]) => url))
      .toEqual(['/api/plugins/checkins/accounts/' + idA]);
  });

  it.each([idB + '&plugin=alpha', idA + '&plugin=beta'])('rejects an unknown or wrong-provider batch account %s without loading any account detail', async target => {
    const fetch = stub(indexData([account(idA, 'alpha')]));
    mount('/channels/checkins?account=' + target + '&batch=batch-1');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('未找到该上游账号。');
    expect(fetch.mock.calls.some(([url]) => url.includes('/accounts/'))).toBe(false);
  });

  it.each(['tab', 'provider'])('leaves a batch handoff when switching %s', async kind => {
    stub(indexData([account(idA, 'fixture'), account(idB, 'beta')]));
    mount('/channels/checkins?account=' + idA + '&batch=batch-1');
    await screen.findByRole('link', { name: '返回签到中心' });
    if (kind === 'tab') {
      fireEvent.click(screen.getByRole('tab', { name: '签到记录' }));
      expect(screen.getByRole('button', { name: '查询签到记录' })).toBeTruthy();
    } else {
      fireEvent.click(within(screen.getByRole('complementary')).getByRole('button', { name: /beta/ }));
      expect(screen.getByRole('link', { name: new RegExp(idB) })).toBeTruthy();
    }
    expect(screen.getByRole('tablist')).toBeTruthy();
  });

  it('renders a pinned async batch view instead of the center when ?batch= is set', async () => {
    const fetch = stub(indexData([account(idA, 'alpha')]));
    mount('/channels/checkins?batch=batch-1');
    expect(await screen.findByRole('heading', { name: '异步批量签到' })).toBeTruthy();
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(fetch.mock.calls.some(([url]) => url === '/api/plugins/checkins')).toBe(false);
    fireEvent.click(screen.getByRole('link', { name: '返回签到中心' }));
    expect(await screen.findByRole('complementary')).toBeTruthy();
    expect(fetch.mock.calls.filter(([url]) => url === '/api/plugins/checkins')).toHaveLength(1);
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

  it('does not count a prior day confirmation as signed today', async () => {
    const old = { occurrence_day: '2026-12-23', due_utc_ms: 1_800_000_000_000, trigger: 'manual',
      status: 'confirmed', claimed_utc_ms: 1_800_000_000_000, started_utc_ms: null, finished_utc_ms: null, verification: null };
    stub(indexData([account(idA, 'alpha', { latest: old, today: { day: '2026-12-24', occurrence: null } })]));
    mount();
    const rail = await screen.findByRole('complementary');
    expect(within(rail).getByRole('button', { name: /alpha/ }).textContent).toContain('0/1');
    expect(screen.getAllByText('待签').length).toBeGreaterThan(0);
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

describe('A2A v3.7.4 parity: master switch, participation, clear records', () => {
  const settingsIndex = (accounts: unknown[], auto_enabled: boolean) => ({
    ...indexData(accounts), settings: { auto_enabled, updated_utc_ms: 1 },
  });

  const routed = (handler: (path: string, init?: RequestInit) => ReturnType<typeof reply> | undefined) => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      calls.push([path, init]);
      const done = handler(path, init);
      if (done) return done;
      if (path === '/api/plugins/checkins/schedules') return reply({ mode: 'admin_upstream_checkin_platform_schedules', customer_checkin_separate: true, schedules: [] });
      if (path === '/api/plugins/checkins/history') return reply({ events: [], next_cursor: null, retained_per_account: 50 });
      throw new Error('unexpected ' + path);
    }));
    return calls;
  };

  it('shows 自动执行已暂停 at the page level and in Stats when the master switch is off (presence)', async () => {
    routed(path => path === '/api/plugins/checkins'
      ? reply(settingsIndex([account(idA, 'alpha')], false)) : undefined);
    mount();
    expect(await screen.findByText('自动执行已暂停')).toBeTruthy();
    const scheduledCell = screen.getByRole('button', { name: /定时签到/ });
    expect(scheduledCell.textContent).toContain('总开关已关闭');
  });

  it('toggles the master switch via PUT settings and refreshes the index', async () => {
    let enabled = true;
    const calls = routed((path, init) => {
      if (path === '/api/plugins/checkins/settings' && init?.method === 'PUT') {
        enabled = JSON.parse(String(init.body)).auto_enabled;
        return reply({ mode: 'admin_upstream_checkin_settings', settings: { auto_enabled: enabled, updated_utc_ms: 2 } });
      }
      if (path === '/api/plugins/checkins') return reply(settingsIndex([account(idA, 'alpha')], enabled));
      return undefined;
    });
    mount('/channels/checkins?tab=schedule');
    const toggle = await screen.findByRole('switch', { name: '自动执行总开关' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    await act(async () => { fireEvent.click(toggle); });
    await vi.waitFor(() => {
      const put = calls.find(([path, init]) => path === '/api/plugins/checkins/settings' && init?.method === 'PUT');
      expect(put).toBeTruthy();
      expect(JSON.parse(String(put![1]!.body))).toEqual({ auto_enabled: false });
    });
    await vi.waitFor(() => expect(screen.getByRole('switch', { name: '自动执行总开关' }).getAttribute('aria-checked')).toBe('false'));
    expect(screen.getByText(/自动执行总开关已关闭/)).toBeTruthy();
  });

  it('keeps the page and toggle paused when a refresh returns pre-save settings', async () => {
    const calls = routed((path, init) => {
      if (path === '/api/plugins/checkins/settings' && init?.method === 'PUT') {
        return reply({ mode: 'admin_upstream_checkin_settings', settings: { auto_enabled: false, updated_utc_ms: 2 } });
      }
      if (path === '/api/plugins/checkins') return reply(settingsIndex([account(idA, 'alpha')], true));
      return undefined;
    });
    mount('/channels/checkins?tab=schedule');
    const toggle = await screen.findByRole('switch', { name: '自动执行总开关' });
    await act(async () => { fireEvent.click(toggle); });
    await vi.waitFor(() => expect(calls.filter(([path]) => path === '/api/plugins/checkins').length).toBeGreaterThan(1));
    expect(screen.getByRole('switch', { name: '自动执行总开关' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText(/自动执行总开关已关闭/)).toBeTruthy();
  });

  it('toggles per-account participation via PUT participation with the account revision fence', async () => {
    const calls = routed((path, init) => {
      if (path === '/api/plugins/checkins/accounts/' + idA + '/participation' && init?.method === 'PUT') {
        return reply({ account: { ...account(idA, 'alpha'), checkin_enabled: false } });
      }
      if (path === '/api/plugins/checkins') return reply(settingsIndex([account(idA, 'alpha')], true));
      return undefined;
    });
    mount();
    const toggle = await screen.findByRole('switch', { name: /参与签到开关/ });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    await vi.waitFor(() => {
      const put = calls.find(([path]) => path === '/api/plugins/checkins/accounts/' + idA + '/participation');
      expect(put).toBeTruthy();
      expect(JSON.parse(String(put![1]!.body))).toEqual({ expected_account_revision: 1, enabled: false });
    });
  });

  it('clears all records after confirmation and surfaces the cleared count', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const calls = routed((path) => {
      if (path === '/api/plugins/checkins/records/clear') {
        return reply({ mode: 'admin_upstream_checkin_records_clear', customer_checkin_separate: true, cleared_accounts: 2 });
      }
      if (path === '/api/plugins/checkins') return reply(settingsIndex([account(idA, 'alpha')], true));
      return undefined;
    });
    mount('/channels/checkins?tab=records');
    fireEvent.click(await screen.findByRole('button', { name: '清空全部' }));
    expect(await screen.findByText('已清空 2 个账号的签到记录。')).toBeTruthy();
    expect(calls.some(([path]) => path === '/api/plugins/checkins/records/clear')).toBe(true);
    confirmSpy.mockRestore();
  });

  it('does not clear records when the admin cancels the confirmation', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const calls = routed(path => path === '/api/plugins/checkins'
      ? reply(settingsIndex([account(idA, 'alpha')], true)) : undefined);
    mount('/channels/checkins?tab=records');
    fireEvent.click(await screen.findByRole('button', { name: '清空全部' }));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(calls.some(([path]) => path === '/api/plugins/checkins/records/clear')).toBe(false);
    confirmSpy.mockRestore();
  });
});

describe('plugin registry accounts are not check-in enrollment IDs', () => {
  const idC = '00000000-0000-4000-8000-000000000003';
  const registry = (overrides: Record<string, unknown> = {}) => ({
    provider_account_id:idA, tenant_id:'tenant-a', provider:'provider-a', plugin_id:'fixture',
    label:'My account', generation:1, revision:5, status:'active', binding_state:'linked',
    checkin_account_id:idB, ...overrides,
  });
  const focused = '/channels/checkins?registry_account='+idA+'&tenant=tenant-a&provider=provider-a&generation=1';
  it('shows newly registered accounts without inventing an enrollment or an executable action', async () => {
    const fetch = stub({...indexData([]), registry_accounts:[registry({binding_state:'unlinked',checkin_account_id:null,status:'pending_login'})]});
    mount();
    const region = await screen.findByRole('region',{name:'插件账号'});
    expect(within(region).getByText('待登录')).toBeTruthy();
    expect(within(region).getByText('未关联签到记录')).toBeTruthy();
    expect(within(region).getByRole('link',{name:'My account'}).getAttribute('href')).toBe(focused);
    expect(within(region).queryByRole('button',{name:'签到'})).toBeNull();
    expect(screen.queryByText('还没有可签到的账号')).toBeNull();
    expect(within(screen.getByRole('complementary')).getByRole('button',{name:/fixture/})).toBeTruthy();
    expect(fetch.mock.calls.some(([url,options])=>url.includes('/run') || options?.method==='POST')).toBe(false);
  });
  it('shows saved identity only for the exact registry revision, searches the profile, and never uses it as an action ID', async () => {
    const receipt = {account_id:idA,tenant_id:'tenant-a',provider:'qoder',revision:5,generation:1,
      name:'Real account', nickname:'Alice', email:'alice@example.test'};
    const fetch = stub({...indexData([account(idB,'fixture')]), registry_accounts:[
      registry({provider:'qoder',label:null}), registry({provider_account_id:idC,provider:'qoder',label:null,
        binding_state:'unlinked',checkin_account_id:null, display_profile:{nickname:'Injected'}})
    ],account_profiles:[receipt,{...receipt,account_id:idC,tenant_id:'other',nickname:'Wrong tenant'}]});
    mount();
    const region = await screen.findByRole('region',{name:'插件账号'});
    expect(within(region).getByRole('link',{name:'alice@example.test'}).getAttribute('href')).toContain('registry_account='+idA);
    expect(within(region).getByRole('link',{name:idC})).toBeTruthy();
    // Executable center rows keep the distinct enrollment ID in their actions.
    const actionLink = screen.getAllByRole('link').find(link =>
      link.textContent?.includes('alice@example.test') && link.getAttribute('href')?.includes('account='+idB));
    expect(actionLink).toBeTruthy();
    expect(within(region).queryByText(/Injected|Wrong tenant/)).toBeNull();
    fireEvent.change(within(region).getByRole('searchbox'),{target:{value:'Real account'}});
    expect(within(region).getByRole('link',{name:'alice@example.test'})).toBeTruthy();
    expect(within(region).queryByRole('link',{name:idC})).toBeNull();
    expect(fetch.mock.calls.every(([url, options]) => ['/api/plugins/checkins','/api/plugins/checkins/schedules','/api/plugins/checkins/vouchers/active'].includes(url)
      && (options?.method ?? 'GET') === 'GET')).toBe(true);
  });
  it('drills down to the verified enrollment only, with no calls except the local index', async () => {
    const fetch = stub({...indexData([account(idB,'fixture')]), registry_accounts:[registry(),registry({provider_account_id:idC,label:'Other',binding_state:'unlinked',checkin_account_id:null})]});
    mount(focused);
    const region = await screen.findByRole('region',{name:'插件账号'});
    expect(within(region).getByRole('heading',{name:'My account'})).toBeTruthy();
    expect(within(region).queryByText('Other')).toBeNull();
    expect(within(region).getByText('暂无签到历史。')).toBeTruthy();
    expect(within(region).getByRole('link',{name:'查看签到详情'}).getAttribute('href')).toBe('/channels/checkins?plugin=fixture&account='+idB);
    expect(within(region).getByRole('link',{name:'前往账号页'}).getAttribute('href')).toBe('/channels?tab=provider-accounts&account='+idA+'&tenant=tenant-a&provider=provider-a&generation=1');
    expect(fetch.mock.calls.map(([url])=>url).filter(u=>u!=='/api/plugins/checkins/vouchers/active')).toEqual(['/api/plugins/checkins']);
  });
  it.each(['&generation=2','&provider=other','&tenant=other','&registry_account='+idC,'&account='+idB,'&batch=batch-1&account='+idB])('rejects ambiguous registry link %s', async extra=>{
    const fetch = stub({...indexData([account(idB,'fixture')]), registry_accounts:[registry()]});
    mount(focused+extra);
    expect(await screen.findByText('未找到匹配的插件账号，请返回账号页重新打开。')).toBeTruthy();
    expect(screen.getByRole('link', { name:'前往账号页' }).getAttribute('href')).toBe('/channels?tab=provider-accounts');
    expect(screen.queryByRole('link',{name:'查看签到详情'})).toBeNull();
    expect(fetch.mock.calls.map(([url])=>url).filter(u=>u!=='/api/plugins/checkins/vouchers/active')).toEqual(['/api/plugins/checkins']);
  });
  it('does not transform ID-only legacy data into a registry record', async () => {
    stub(indexData([account(idA,'fixture')]));
    mount(focused);
    expect(await screen.findByText('当前服务器未提供插件账号签到关联。')).toBeTruthy();
    expect(screen.queryByRole('link',{name:'查看签到详情'})).toBeNull();
  });
  it('does not link an enrollment with a mismatched source plugin', async () => {
    stub({...indexData([account(idB,'other')]),registry_accounts:[registry()]});
    mount(focused);
    expect(await screen.findByText('无法确认签到关联')).toBeTruthy();
    expect(screen.queryByRole('link',{name:'查看签到详情'})).toBeNull();
  });
  it('fails closed when two registry accounts claim the same enrollment', async () => {
    const fetch = stub({...indexData([account(idB,'fixture')]),registry_accounts:[registry(),registry({provider_account_id:idC})]});
    mount(focused);
    expect(await screen.findByText('无法读取上游签到状态。')).toBeTruthy();
    expect(screen.queryByText('My account')).toBeNull();
    expect(screen.queryByRole('link',{name:'查看签到详情'})).toBeNull();
    expect(fetch.mock.calls.map(([url])=>url).filter(u=>u!=='/api/plugins/checkins/vouchers/active')).toEqual(['/api/plugins/checkins']);
  });
});
