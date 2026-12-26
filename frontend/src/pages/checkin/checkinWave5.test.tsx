import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CenterTab from './CenterTab';
import CheckinRetainedHistory from '../../components/CheckinRetainedHistory';
import type { CheckinAccount, CheckinIndex } from './types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, string | number>) =>
      opts ? Object.entries(opts).reduce((acc, [k, v]) => acc.replace(`{{${k}}}`, String(v)), key) : key,
    i18n: { language: 'zh' },
  }),
}));

const idA = '00000000-0000-4000-8000-000000000001';
const idB = '00000000-0000-4000-8000-000000000002';

function makeAccount(id: string, plugin: string, capabilityState: 'supported' | 'unsupported' = 'supported'): CheckinAccount {
  return {
    account_id: id,
    account_revision: 3,
    account_active: true,
    checkin_enabled: true,
    plugin_id: plugin,
    plugin_version: '1.0.0',
    package_digest: 'a'.repeat(64),
    capability: { state: capabilityState, reason: capabilityState === 'supported' ? 'provider_declares_checkin' : 'provider_declares_no_checkin', method: capabilityState === 'supported' ? 'checkin.claim' : null },
    plan: { cron: '0 8 * * *', timezone: 'UTC', auto_enabled: false, revision: 0, exists: false, updated_utc_ms: null },
    latest: null,
    history_count: 0,
  };
}

function makeIndex(accounts: CheckinAccount[], hostAvailable = true): CheckinIndex {
  return {
    mode: 'admin_upstream_checkin',
    accounts,
    hostAvailable,
    customer_checkin_separate: true,
    settings: null,
  } as unknown as CheckinIndex;
}

const okEnvelope = (data: unknown) =>
  new Response(JSON.stringify({ success: true, data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
});

describe('Wave 5 Checkin Center parity', () => {
  it('dispatches inline single-account checkin with revision fence and calls onChanged', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      okEnvelope({ outcome: 'confirmed', checked_in: true }),
    );
    const onChanged = vi.fn();
    const row = makeAccount(idA, 'alpha');

    render(
      <MemoryRouter>
        <CenterTab index={makeIndex([row], true)} scoped={[row]} filter="" onChanged={onChanged} />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: '签到' }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe(`/api/plugins/checkins/accounts/${idA}/run`);
    expect(JSON.parse(String(init?.body))).toEqual({ expected_account_revision: 3 });
    expect(await screen.findByText('已确认签到成功。')).toBeTruthy();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('disables inline checkin button when host is unavailable or capability is unsupported', () => {
    const supported = makeAccount(idA, 'alpha', 'supported');
    const unsupported = makeAccount(idB, 'beta', 'unsupported');

    const { rerender } = render(
      <MemoryRouter>
        <CenterTab index={makeIndex([supported], false)} scoped={[supported]} filter="" />
      </MemoryRouter>,
    );
    expect((screen.getByRole('button', { name: '签到' }) as HTMLButtonElement).disabled).toBe(true);

    rerender(
      <MemoryRouter>
        <CenterTab index={makeIndex([unsupported], true)} scoped={[unsupported]} filter="" />
      </MemoryRouter>,
    );
    expect((screen.getByRole('button', { name: '签到' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('supports UTC date presets, server-side keyword searches, and reset while keeping list role', async () => {
    const at = Date.parse('2026-12-20T08:00:00Z');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      okEnvelope({
        retained_per_account: 200,
        next_cursor: null,
        events: [
          {
            current_plugin_id: 'alpha',
            account_id: idA,
            event: { seq: 2, at_utc_ms: at, trigger: 'manual', occurrence_day: '2026-12-20', outcome: 'confirmed' },
          },
          {
            current_plugin_id: 'beta',
            account_id: idB,
            event: { seq: 1, at_utc_ms: at - 1000, trigger: 'scheduled', occurrence_day: '2026-12-20', outcome: 'rejected' },
          },
        ],
      }),
    );

    render(
      <MemoryRouter>
        <CheckinRetainedHistory plugins={['alpha', 'beta']} accounts={[]} />
      </MemoryRouter>,
    );

    // Must NOT auto-fetch on mount
    expect(fetchSpy).not.toHaveBeenCalled();

    // Quick UTC date presets update date inputs
    fireEvent.click(screen.getByRole('button', { name: '今天' }));
    const fromInput = screen.getByLabelText('起始日期（UTC）') as HTMLInputElement;
    const toInput = screen.getByLabelText('结束日期（UTC）') as HTMLInputElement;
    expect(fromInput.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(fromInput.value).toBe(toInput.value);

    fireEvent.click(screen.getByRole('button', { name: '全部时间' }));
    expect(fromInput.value).toBe('');
    expect(toInput.value).toBe('');

    fireEvent.click(screen.getByRole('button', { name: '查询签到记录' }));
    const list = await screen.findByRole('list');
    expect(within(list).getByText('已确认签到成功')).toBeTruthy();
    expect(within(list).getByText('上游拒绝')).toBeTruthy();

    // A changed keyword invalidates prior rows and queries all retained records explicitly.
    const kwInput = screen.getByLabelText('搜索保留记录（账号名称或 ID、插件、结果、本地日期）');
    fireEvent.change(kwInput, { target: { value: 'beta' } });
    expect(screen.queryByRole('list')).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fetchSpy.mockResolvedValueOnce(okEnvelope({
      retained_per_account: 200, next_cursor: null,
      events: [{ current_plugin_id: 'beta', account_id: idB, current_account_label: 'Beta Team',
        event: { seq: 1, at_utc_ms: at - 1000, trigger: 'scheduled', occurrence_day: '2026-12-20', outcome: 'rejected' } }],
    }));
    fireEvent.click(screen.getByRole('button', { name: '查询签到记录' }));
    const results=await screen.findByRole('list');
    expect(within(results).queryByText('已确认签到成功')).toBeNull();
    expect(within(results).getByText('上游拒绝')).toBeTruthy();
    expect(within(results).getByRole('link', {name: /Beta Team/})).toBeTruthy();
    expect(new URL(String(fetchSpy.mock.calls[1][0]), 'http://localhost').searchParams.get('keyword')).toBe('beta');

    // Reset clears keyword and loaded view
    fireEvent.click(screen.getByRole('button', { name: '重置筛选' }));
    expect((kwInput as HTMLInputElement).value).toBe('');
  });
});
