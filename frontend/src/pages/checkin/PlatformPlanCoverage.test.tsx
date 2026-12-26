import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type PlatformSchedule, getPlatformPlanCoverage } from '../../api/checkinPlatform';
import PlatformPlanCoverage from './PlatformPlanCoverage';
import type { CheckinIndex } from './types';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const id = (n: number) => '12345678-1234-4000-a000-' + String(n).padStart(12, '0');
const schedule: PlatformSchedule = { plugin_id: 'alpha', revision: 5, cron: '0 12 * * *', timezone: 'UTC',
  enabled: true, created_utc_ms: 1, updated_utc_ms: 2, summary: null };
const reg = (n: number, binding_state: 'linked' | 'unlinked' | 'mismatch' = 'linked') => ({
  provider_account_id: id(n), label: 'Same name', tenant_id: 'team', generation: 2, revision: 4,
  provider: 'example', status: 'active', plugin_id: 'alpha', binding_state,
  checkin_account_id: binding_state === 'linked' ? id(100 + n) : null,
});
const index = { accounts: [1, 2, 3, 4, 7].map(n => ({ account_id: id(100 + n), account_active: true, plugin_id: 'alpha' })),
  registryAccounts: [reg(1), reg(2), reg(3), reg(4), reg(5, 'unlinked'), reg(6, 'mismatch'), reg(7)] } as unknown as CheckinIndex;
const saved = { cron: '0 12 * * *', timezone: 'UTC', auto_enabled: true, revision: 3, updated_utc_ms: 26 };
const coverage = [
  { account_id: id(101), registry_account: reg(1), state: 'matches', saved_plan: saved },
  { account_id: id(102), registry_account: reg(2), state: 'differs', saved_plan: { ...saved, timezone: 'Asia/Tokyo' } },
  { account_id: id(103), registry_account: reg(3), state: 'not_configured', saved_plan: null },
  { account_id: id(104), registry_account: reg(4), state: 'unknown', saved_plan: null },
  { account_id: null, registry_account: reg(5, 'unlinked'), state: 'not_linked', saved_plan: null },
  { account_id: null, registry_account: reg(6, 'mismatch'), state: 'binding_mismatch', saved_plan: null },
  { account_id: id(107), registry_account: reg(7), state: 'calendar_window', saved_plan: saved },
];
const data = { schedule, coverage, mode: 'admin_upstream_checkin_platform_schedule_results', customer_checkin_separate: true };
const reply = (receipt: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data: receipt }) });
const view = (snapshot = index) => <MemoryRouter><PlatformPlanCoverage index={snapshot} schedule={schedule} /></MemoryRouter>;

describe('account coverage is an explicit local read', () => {
  it('distinguishes matching config, new enrollment, missing registry binding, calendar overrides and unknown state', async () => {
    const fetch = vi.fn(async () => reply(data)); vi.stubGlobal('fetch', fetch);
    render(view());
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '账号计划覆盖' }));
    expect(await screen.findByText('与平台计划一致')).toBeTruthy();
    for (const text of ['与平台计划不同', '优先使用账号签到时段', '无法确认签到关联', '未配置账号计划', '签到计划状态未知', '未关联签到记录']) {
      expect(screen.getByText(text)).toBeTruthy();
    }
    const row = within(screen.getByText('未配置账号计划').closest('li')!);
    expect(row.getByRole('link', { name: '编辑账号签到计划' }).getAttribute('href')).toBe('/channels/checkins?tab=schedule&plugin=alpha&account=' + id(103));
    for (const text of ['签到计划状态未知', '无法确认签到关联', '未关联签到记录']) {
      expect(within(screen.getByText(text).closest('li')!).queryByText('编辑账号签到计划')).toBeNull();
    }
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: id(6) } });
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByRole('link', { name: '前往账号页' }).getAttribute('href')).toContain('account=' + id(6) + '&tenant=team&provider=example&generation=2');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('/api/plugins/checkins/schedules/alpha/results', expect.objectContaining({ method: 'GET' }));
  });

  it('hides stale snapshots and never offers an editor for changed registry generation', async () => {
    const fetch = vi.fn(async () => reply(data)); vi.stubGlobal('fetch', fetch);
    const { rerender } = render(view());
    fireEvent.click(screen.getByText('账号计划覆盖'));
    expect(await screen.findByText('未配置账号计划')).toBeTruthy();
    const changed = { ...index, registryAccounts: index.registryAccounts?.map(row => ({ ...row, generation: 3 })) };
    rerender(view(changed));
    expect(screen.queryByText('未配置账号计划')).toBeNull();
    fireEvent.click(screen.getByText('账号计划覆盖'));
    await screen.findByText('未配置账号计划');
    expect(screen.queryByText('编辑账号签到计划')).toBeNull();
  });

  it('withdraws prior evidence on read failure; retry never writes or substitutes zero', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(reply(data)).mockResolvedValueOnce(reply({ ...data, coverage: undefined }))
      .mockResolvedValueOnce(reply({ ...data, coverage: [] })); vi.stubGlobal('fetch', fetch);
    render(view());
    fireEvent.click(screen.getByText('账号计划覆盖'));
    await screen.findByText('与平台计划一致');
    fireEvent.click(screen.getByText('重新读取'));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText('与平台计划一致')).toBeNull();
    expect(screen.queryByText('没有匹配的上游账号。')).toBeNull();
    fireEvent.click(screen.getByText('重新读取'));
    expect(await screen.findByText('没有匹配的上游账号。')).toBeTruthy();
    expect(fetch.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true);
  });

  it.each([
    ['another plugin', { ...data, schedule: { ...schedule, plugin_id: 'other' } }],
    ['different revision', { ...data, schedule: { ...schedule, revision: 6 } }],
    ['duplicate enrollment', { ...data, coverage: [coverage[0], coverage[0]] }],
    ['swapped enrollment', { ...data, coverage: [{ ...coverage[0], account_id: id(102) }] }],
    ['cross-plugin directory', { ...data, coverage: [{ ...coverage[0], registry_account: { ...reg(1), plugin_id: 'other' } }] }],
    ['contradictory match', { ...data, coverage: [{ ...coverage[1], state: 'matches' }] }],
    ['contradictory difference', { ...data, coverage: [{ ...coverage[0], state: 'differs' }] }],
    ['unknown with saved plan', { ...data, coverage: [{ ...coverage[0], state: 'unknown' }] }],
  ])('rejects %s evidence', async (_reason, receipt) => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(receipt)));
    await expect(getPlatformPlanCoverage(new AbortController().signal, schedule)).rejects.toThrow();
  });
});
