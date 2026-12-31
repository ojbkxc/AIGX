import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import MakeupTab from './MakeupTab';
import type { CheckinAccount, CheckinIndex } from './types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, string>) => key.replace(/\{\{(\w+)\}\}/g, (_, name) => String(vars?.[name])),
    i18n: { language: 'zh' },
  }),
}));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function account(plugin: string, cron: string): CheckinAccount {
  return { account_id: plugin + cron, account_revision: 2, account_active: true, checkin_enabled: true,
    plugin_id: plugin, plugin_version: '1.0', package_digest: 'a'.repeat(64), history_count: 0, latest: null,
    capability: { state: 'supported', method: 'checkin.claim', reason: 'provider_declares_checkin' },
    plan: { cron, timezone: 'Asia/Shanghai', auto_enabled: true, revision: 1, exists: true, updated_utc_ms: 1 } };
}
const defaults = { enabled: false, time: '00:10', gap_minutes: 10, revision: 2, updated_utc_ms: 5 };
const settings = { auto_enabled: true, updated_utc_ms: 0, makeup: defaults, makeup_platforms: {} };
const accounts = [account('alpha', '0 8 * * *'), account('alpha', '55 23 * * *'), account('alpha', '*/5 * * * *'), account('beta', '0 12 * * *')];
const index: CheckinIndex = { accounts, settings, hostAvailable: true };
const panel = (value = index, onChanged = vi.fn(), stale = false) => <MemoryRouter>
  <MakeupTab index={value} scoped={value.accounts.filter(a => a.plugin_id === 'alpha')} activePlugin="alpha" onChanged={onChanged} stale={stale} />
</MemoryRouter>;
const dialog = () => within(screen.getByRole('dialog'));
const open = () => fireEvent.click(screen.getByRole('switch', { name: 'alpha 定时补签开关' }));

describe('makeup editor', () => {
  it('previews local windows, excludes opted-out accounts and saves only the selected platform after confirmation', async () => {
    const win = account('alpha', '0 11 * * *');
    win.plan.auto_enabled = false;
    win.calendar_window = { schema: 1, enabled: true, timezone: 'UTC', window: { start_minute: 600, end_minute: 630 },
      next: { at_utc_ms: 1_800_000_000_000, local_date: '2027-01-03' } };
    const rule = { ...defaults, revision: 3, enabled: true, time: '08:30', updated_utc_ms: 10 };
    const saved = { ...settings, makeup: { ...defaults, revision: 3 }, makeup_platforms: { alpha: { rule, updated_utc_ms: 10 } } };
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ success: true,
      data: { mode: 'admin_upstream_checkin_settings', customer_checkin_separate: true, settings: saved } })));
    vi.stubGlobal('fetch', fetch);
    const changed = vi.fn();
    render(panel({ ...index, accounts: [...accounts, win, { ...account('alpha', '0 9 * * *'), checkin_enabled: false }] }, changed));
    expect(screen.queryByText('全平台默认设置')).toBeNull();
    open();
    expect(dialog().getByText('08:10')).toBeTruthy();
    expect(dialog().getByText('10:40')).toBeTruthy();
    expect(dialog().getByText('跨日跳过')).toBeTruthy();
    expect(dialog().getByText('多时刻计划不补签')).toBeTruthy();
    expect(dialog().queryByText('09:10')).toBeNull();
    expect(dialog().queryByText('beta')).toBeNull();
    fireEvent.change(dialog().getByLabelText('补签不早于'), { target: { value: '08:30' } });
    expect(dialog().getByText('08:30')).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(dialog().getByText('确认启用补签'));
    await waitFor(() => expect(changed).toHaveBeenCalledWith(saved));
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect([url, init?.method]).toEqual(['/api/plugins/checkins/settings', 'PUT']);
    expect(JSON.parse(String(init?.body))).toEqual({ plugin_id: 'alpha', inherit: false,
      makeup: { expected_revision: 2, time: '08:30', gap_minutes: 10, enabled: true, confirm: true } });
  });

  it('blocks an invalid gap, stale polls and changed revisions inside the portalled dialog', () => {
    const { rerender } = render(panel());
    open();
    const save = dialog().getByText('确认启用补签').closest('button')!;
    const gap = dialog().getByLabelText('结束后等待（分钟）');
    fireEvent.change(gap, { target: { value: '121' } });
    expect(save.disabled).toBe(true);
    fireEvent.change(gap, { target: { value: '0' } });
    expect(save.disabled).toBe(false);
    expect(dialog().getByText('08:01')).toBeTruthy();
    rerender(panel(index, vi.fn(), true));
    expect(save.disabled).toBe(true);
    rerender(panel({ ...index, settings: { ...settings, makeup: { ...defaults, revision: 3 } } }));
    expect(save.disabled).toBe(true);
    expect(dialog().getByRole('alert').textContent).toContain('设置已变化');
  });

  it('warns on pauses and does not claim success on a conflicting reset', async () => {
    const rule = { ...defaults, enabled: true };
    const fetch = vi.fn(async () => new Response('{}', { status: 409 }));
    vi.stubGlobal('fetch', fetch);
    render(panel({ ...index, hostAvailable: false, settings: { ...settings, auto_enabled: false,
      makeup_platforms: { alpha: { rule, updated_utc_ms: 5 } } } }));
    expect(screen.getByText(/所有补签计划已暂停/)).toBeTruthy();
    expect(screen.getByText(/运行环境不可用/)).toBeTruthy();
    fireEvent.click(screen.getByText('恢复默认'));
    fireEvent.click(dialog().getByText('确认恢复默认'));
    expect((await dialog().findByRole('alert')).textContent).toContain('设置已变化');
    expect(screen.queryByText('已保存补签设置。')).toBeNull();
    expect(screen.getByRole('switch', { name: 'alpha 定时补签开关' }).getAttribute('aria-checked')).toBe('true');
  });
});
