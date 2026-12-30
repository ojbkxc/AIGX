import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ScheduleTab from './ScheduleTab';
import CheckinMasterSwitch from './MasterSwitch';
import type { CheckinAccount, CheckinIndex } from './types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (text: string, vars?: Record<string, unknown>) => (vars
      ? text.replace(/\{\{(\w+)\}\}/g, (match, key: string) => (key in vars ? String(vars[key]) : match))
      : text),
    i18n: { language: 'zh-CN' },
  }),
}));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const account = (account_id: string, plugin_id: string) => ({
  account_id, account_revision: 1, account_active: true, plugin_id, plugin_version: '1',
  package_digest: 'a'.repeat(64), capability: { state: 'supported', reason: 'provider_declares_checkin', method: 'checkin.claim' },
  plan: { cron: '0 8 * * *', timezone: 'Asia/Shanghai', auto_enabled: false, revision: 0, exists: false, updated_utc_ms: null },
  latest: null, history_count: 0, calendar_window: null,
}) as unknown as CheckinAccount;

const index = (accounts: CheckinAccount[]) => ({ accounts, hostAvailable: true }) as unknown as CheckinIndex;

const summary = (over: Record<string, unknown> = {}) => ({
  accounts_total: 1, accounts_enabled: 1, done_today: 0, failed_today: 0,
  manual_today: 0, pending_today: 1, unknown_today: 0, last_activity_utc_ms: null, ...over,
});
const schedule = (over: Record<string, unknown> = {}) => ({
  plugin_id: 'alpha', cron: '0 8 * * *', timezone: 'Asia/Shanghai', enabled: false,
  revision: 1, created_utc_ms: 1, updated_utc_ms: 2, summary: summary(), ...over,
});
const reply = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });

describe('ScheduleTab platform-level plans', () => {
  it('does not replace a slow schedule read on each index poll', async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Promise<never>(() => {}));
    vi.stubGlobal('fetch', fetch);
    const rows = [account('a', 'alpha')];
    const view = () => <MemoryRouter><ScheduleTab index={index(rows)} scoped={rows} /></MemoryRouter>;
    const { rerender, unmount } = render(view());
    rerender(view());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(false);
    unmount();
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it('does not assume a platform is available while the schedule list is pending or failed', async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(reply({ schedules: [] }));
    vi.stubGlobal('fetch', fetch);
    const rows = [account('a', 'alpha')];
    render(<MemoryRouter><ScheduleTab index={index(rows)} scoped={rows} /></MemoryRouter>);
    const create = screen.getByRole('button', { name: '新建平台级计划' }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    const retry = await screen.findByRole('button', { name: '重试' });
    expect(create.disabled).toBe(true);
    await act(async () => { fireEvent.click(retry); });
    expect(create.disabled).toBe(false);
  });

  it('keeps confirmed master settings while the refreshed index is delayed or stale', async () => {
    const settings = { auto_enabled: false, updated_utc_ms: 20 };
    const previous = { ...index([]), settings: { auto_enabled: true, updated_utc_ms: 10 } };
    const changed = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => reply({ settings })));
    const { rerender } = render(<CheckinMasterSwitch index={previous} onChanged={changed} />);
    const toggle = screen.getByRole('switch', { name: '自动执行总开关' });
    await act(async () => { fireEvent.click(toggle); });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    rerender(<CheckinMasterSwitch index={{ ...previous, settings: { ...previous.settings } }} />);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    rerender(<CheckinMasterSwitch index={{ ...previous, settings: { auto_enabled: true, updated_utc_ms: 30 } }} />);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it('lists platform plans and shows the account-level section', async () => {
    const rows = [schedule({ enabled: true, summary: summary({ accounts_total: 2, accounts_enabled: 2, done_today: 1 }) })];
    const fetch = vi.fn(async (path: string) => {
      if (path === '/api/plugins/checkins/schedules') return reply({ mode: 'admin_upstream_checkin_platform_schedules', customer_checkin_separate: true, schedules: rows });
      throw new Error('unexpected ' + path);
    });
    vi.stubGlobal('fetch', fetch);
    render(<MemoryRouter><ScheduleTab index={index([account('a', 'alpha')])} scoped={[account('a', 'alpha')]} /></MemoryRouter>);
    expect(await screen.findByText('alpha')).toBeTruthy();
    expect(screen.getByText(/账号 2 个/)).toBeTruthy();
    expect(screen.getByText('账号级计划')).toBeTruthy();
  });

  it('creates a platform plan (default off) and applies it to the plugin accounts', async () => {
    let created = false;
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/plugins/checkins/schedules' && (init?.method ?? 'GET') === 'GET') {
        return reply({ mode: 'admin_upstream_checkin_platform_schedules', customer_checkin_separate: true,
          schedules: created ? [schedule()] : [] });
      }
      if (path === '/api/plugins/checkins/schedules' && init?.method === 'POST') {
        created = true;
        expect(JSON.parse(String(init.body))).toEqual({ plugin_id: 'alpha', cron: '0 8 * * *', timezone: 'Asia/Shanghai', enabled: false });
        return reply({
          schedule: schedule(),
          results: [{ account_id: 'a', plugin_id: 'alpha', ok: false, outcome: 'conflict' }],
        });
      }
      throw new Error('unexpected ' + path + ' ' + (init?.method ?? 'GET'));
    });
    vi.stubGlobal('fetch', fetch);
    render(<MemoryRouter><ScheduleTab index={index([account('a', 'alpha')])} scoped={[account('a', 'alpha')]} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: '新建平台级计划' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText(/应用结果/)).toBeTruthy();
    expect(screen.getByText(/冲突/, { selector: '.ck-platform-apply li' })).toBeTruthy();
    expect(await screen.findByText('alpha')).toBeTruthy();
  });

  it('toggles a platform plan with the revision fence and loads result details', async () => {
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/plugins/checkins/schedules' && (init?.method ?? 'GET') === 'GET') {
        return reply({ mode: 'admin_upstream_checkin_platform_schedules', customer_checkin_separate: true,
          schedules: [schedule()] });
      }
      if (path === '/api/plugins/checkins/schedules/alpha' && init?.method === 'PUT') {
        expect(JSON.parse(String(init.body))).toEqual({
          expected_revision: 1, cron: '0 8 * * *', timezone: 'Asia/Shanghai', enabled: true,
        });
        return reply({ schedule: schedule({ enabled: true, revision: 2 }), results: [] });
      }
      if (path === '/api/plugins/checkins/schedules/alpha/results') {
        return reply({ mode: 'admin_upstream_checkin_platform_schedule_results', customer_checkin_separate: true,
          schedule: schedule(),
          results: [{ account_id: 'acc-1', plugin_id: 'alpha', account_active: true,
            plan: { cron: '0 8 * * *', timezone: 'Asia/Shanghai', auto_enabled: true, revision: 1, exists: true },
            latest: null, history_count: 3 }] });
      }
      throw new Error('unexpected ' + path);
    });
    vi.stubGlobal('fetch', fetch);
    render(<MemoryRouter><ScheduleTab index={index([account('a', 'alpha')])} scoped={[account('a', 'alpha')]} /></MemoryRouter>);
    const toggle = await screen.findByRole('switch', { name: '启停平台级计划 alpha' });
    fireEvent.click(toggle);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(
      '/api/plugins/checkins/schedules/alpha',
      expect.objectContaining({ method: 'PUT' }),
    ));
    fireEvent.click(screen.getByRole('button', { name: '结果明细' }));
    expect(await screen.findByText('acc-1')).toBeTruthy();
    expect(screen.getByText(/历史 3 条/)).toBeTruthy();
    // Clicking again toggles details closed
    const detailBtn = screen.getByRole('button', { name: '结果明细' });
    expect(detailBtn.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(detailBtn);
    expect(screen.queryByText('acc-1')).toBeNull();
    expect(detailBtn.getAttribute('aria-expanded')).toBe('false');
  });

  it('filters platform cards by activePlugin, exposes reset, and preserves plugin in drill-down hrefs', async () => {
    const onSelectPlugin = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/plugins/checkins/schedules') {
        return reply({
          mode: 'admin_upstream_checkin_platform_schedules',
          customer_checkin_separate: true,
          schedules: [schedule({ plugin_id: 'alpha' }), schedule({ plugin_id: 'beta' })],
        });
      }
      throw new Error('unexpected ' + path);
    }));
    render(<MemoryRouter>
      <ScheduleTab
        index={index([account('a', 'alpha'), account('b', 'beta')])}
        scoped={[account('a', 'alpha')]}
        activePlugin="alpha"
        onSelectPlugin={onSelectPlugin}
      />
    </MemoryRouter>);
    expect(await screen.findByText('alpha', { selector: 'strong' })).toBeTruthy();
    expect(screen.queryByText('beta', { selector: 'strong' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '查看全部平台' }));
    expect(onSelectPlugin).toHaveBeenCalledWith('');
    fireEvent.click(screen.getByText(/未开启计划的账号/));
    expect(screen.getByRole('link', { name: '编辑计划' }).getAttribute('href')).toBe(
      '/channels/checkins?tab=schedule&plugin=alpha&account=a',
    );
  });
});
