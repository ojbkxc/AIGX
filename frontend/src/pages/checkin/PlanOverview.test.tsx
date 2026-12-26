import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCheckinPlanOverview } from '../../api/checkinPlanOverview';
import type { CheckinIndex } from './types';
import PlanOverview from './PlanOverview';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (text: string) => text, i18n: { language: 'zh-CN' } }),
}));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const id = (n: number) => '12345678-1234-4000-a000-' + String(n).padStart(12, '0');
const reg = (n: number, plugin = 'alpha', bound = true) => ({
  provider_account_id: id(100 + n), tenant_id: 'team', provider: plugin, plugin_id: plugin,
  label: '同名账号', generation: 2, revision: 3, status: 'active', binding_state: bound ? 'linked' : 'unlinked',
  checkin_account_id: bound ? id(n) : null,
});
const a = (n: number, relation: string, plugin = 'alpha') => ({
  account_id: id(n), registry_account: reg(n, plugin), plan_revision: 1, updated_utc_ms: 20,
  effective_auto_enabled: true, platform_relation: relation,
});
const group = (cron: string, relation: string, n: number, plugin = 'alpha') => ({
  kind: 'cron', cron, timezone: 'UTC', auto_enabled: true, window: null, accounts: [a(n, relation, plugin)],
});
const data = {
  mode: 'admin_upstream_checkin_schedule_plan_overview', customer_checkin_separate: true, as_of_utc_ms: 25, master_enabled: false,
  plugins: [
    { plugin_id: 'alpha', platform_schedule: { plugin_id: 'alpha', cron: '0 8 * * *', timezone: 'UTC', enabled: true, revision: 2 },
      groups: [group('0 8 * * *', 'matches', 1), group('0 10 * * *', 'differs', 2),
        { kind: 'calendar_window', cron: null, timezone: 'UTC', auto_enabled: true,
          window: { start_minute: 540, end_minute: 600 }, accounts: [a(3, 'calendar_window')] },
        { kind: 'not_linked', cron: null, timezone: null, auto_enabled: null, window: null,
          accounts: [{ account_id: null, registry_account: reg(4, 'alpha', false), plan_revision: null,
            updated_utc_ms: null, platform_relation: 'not_linked', effective_auto_enabled: null }] }] },
    { plugin_id: 'beta', platform_schedule: null, groups: [group('0 6 * * *', 'no_platform', 5, 'beta')] },
  ],
};
const index = {
  accounts: [1, 2, 3, 5].map(n => ({ account_id: id(n), account_active: true, plugin_id: n === 5 ? 'beta' : 'alpha' })),
  registryAccounts: [reg(1), reg(2), reg(3), reg(4, 'alpha', false), reg(5, 'beta')],
} as unknown as CheckinIndex;
const reply = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });
const view = (scope = '', snapshot = index) => <MemoryRouter><PlanOverview index={snapshot} scope={scope} /></MemoryRouter>;

describe('saved check-in plan overview', () => {
  it('shows actual independent scopes, windows and conflict filter, without auto writes or fabricated execution', async () => {
    const fetch = vi.fn(async () => reply(data)); vi.stubGlobal('fetch', fetch);
    render(view());
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '实际账号计划总览' }));
    expect(await screen.findByText('09:00–10:00')).toBeTruthy();
    expect(screen.getByText('自动执行已暂停')).toBeTruthy();
    expect(screen.getByText('与平台计划不同')).toBeTruthy();
    expect(screen.getByText('与平台计划一致')).toBeTruthy();
    expect(screen.getByText('0 6 * * *')).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: '计划状态' }), { target: { value: 'differs' } });
    expect(screen.getByText('与平台计划不同')).toBeTruthy();
    expect(screen.queryByText('与平台计划一致')).toBeNull();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: id(102) } });
    const account = within(screen.getByText(id(102)).closest('li')!);
    expect(account.getByRole('link', { name: '编辑账号签到计划' }).getAttribute('href'))
      .toBe('/channels/checkins?tab=schedule&plugin=alpha&account=' + id(2));
    expect(screen.queryByText(id(103))).toBeNull();
    expect(fetch.mock.calls).toHaveLength(1);
    expect(fetch).toHaveBeenCalledWith('/api/plugins/checkins/schedule-plan-overview', expect.objectContaining({ method: 'GET' }));
  });

  it('hides prior scope on change, blocks stale registry editor links and treats older backend as unavailable', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(reply(data)).mockResolvedValueOnce(reply(data))
      .mockResolvedValueOnce({ ok: false, status: 404 });
    vi.stubGlobal('fetch', fetch);
    const { rerender } = render(view());
    fireEvent.click(screen.getByRole('button', { name: '实际账号计划总览' }));
    await screen.findByText('与平台计划一致');
    const stale = { ...index, registryAccounts: index.registryAccounts!.map(row => ({ ...row, generation: 3 })) };
    rerender(view('beta', stale));
    expect(screen.queryByText('与平台计划一致')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '实际账号计划总览' }));
    await screen.findByText('0 6 * * *');
    expect(screen.queryByText('09:00–10:00')).toBeNull();
    expect(screen.queryByRole('link', { name: '编辑账号签到计划' })).toBeNull();
    fireEvent.click(screen.getByText('重新读取'));
    await screen.findByRole('alert');
    expect(screen.queryByText('0 6 * * *')).toBeNull();
    expect(screen.queryByText('没有匹配的上游账号。')).toBeNull();
  });

  it('cancels pending read and never displays its result', async () => {
    let resolve!: (value: unknown) => void;
    const fetch = vi.fn(() => new Promise(r => { resolve = r; })); vi.stubGlobal('fetch', fetch);
    render(view());
    const button = screen.getByRole('button', { name: '实际账号计划总览' });
    fireEvent.click(button);
    fireEvent.click(button);
    resolve(reply(data));
    expect(screen.queryByText('与平台计划一致')).toBeNull();
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it.each([
    { ...data, plugins: [data.plugins[0], data.plugins[0]] },
    { ...data, plugins: [{ ...data.plugins[0], groups: [group('0 8 * * *', 'matches', 1), group('0 8 * * *', 'differs', 2)] }] },
    { ...data, plugins: [{ ...data.plugins[0], groups: [group('0 8 * * *', 'matches', 1), group('0 10 * * *', 'differs', 1)] }] },
    { ...data, plugins: [{ ...data.plugins[1], groups: [group('0 6 * * *', 'no_platform', 5, 'alpha')] }] },
  ])('fails closed on malformed group or identity %j', async malformed => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(malformed)));
    await expect(getCheckinPlanOverview(new AbortController().signal)).rejects.toThrow();
  });
});
