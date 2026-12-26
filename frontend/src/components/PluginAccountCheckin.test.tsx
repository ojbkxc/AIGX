import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PluginAccountCheckin from './PluginAccountCheckin';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (value: string) => value }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';

function view(overrides: Record<string, unknown> = {}) {
  return {
    account_id: ACCOUNT_ID,
    plugin_id: 'agent2api-wasm-fixture',
    plugin_version: '1.0.0',
    package_digest: 'a'.repeat(64),
    account_revision: 1,
    account_active: true,
    capability: {
      state: 'supported',
      reason: 'provider_declares_checkin',
      method: 'checkin.claim',
      declared: { checkin: true, claims: true },
    },
    plan: {
      cron: '0 8 * * *',
      timezone: 'Asia/Shanghai',
      auto_enabled: false,
      revision: 0,
      exists: false,
      updated_utc_ms: null,
    },
    today: { day: (overrides.latest as { occurrence_day?: string } | null)?.occurrence_day ?? '2026-12-23', occurrence: overrides.latest ?? null }, latest: null,
    history_count: 0,
    ...overrides,
  };
}

function reply(data: unknown) {
  return { ok: true, status: 200, json: async () => ({ success: true, data }) };
}

describe('plugin upstream check-in panel', () => {
  it('shows unsupported check-in explicitly and never offers a run action', async () => {
    const capability = {
      state: 'unsupported',
      reason: 'claims_only_not_checkin',
      method: null,
      declared: { checkin: false, claims: true },
    };
    const fetch = vi.fn(async () => reply({ account: view({ capability }), history: [] }));
    vi.stubGlobal('fetch', fetch);
    render(<PluginAccountCheckin accountId={ACCOUNT_ID} />);
    fireEvent.click(screen.getByRole('button', { name: '上游签到' }));
    await screen.findByText('不支持签到：插件仅声明积分/奖励领取，不提供每日签到。');
    expect(screen.queryByRole('button', { name: '手动签到' })).toBeNull();
    expect(screen.queryByRole('button', { name: '核对上游状态（不补签）' })).toBeNull();
    const toggle = screen.getByRole('switch', { name: '自动签到' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect((toggle as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('高级设置').closest('details')?.open).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('runs manual check-in once and keeps auto check-in off by default', async () => {
    const confirmed = {
      occurrence_day: '2026-12-18',
      due_utc_ms: 1_800_000_000_000,
      trigger: 'manual',
      status: 'confirmed',
      claimed_utc_ms: 1_800_000_000_000,
      started_utc_ms: 1_800_000_000_000,
      finished_utc_ms: 1_800_000_000_500,
      verification: null,
    };
    let detailCalls = 0;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url.endsWith('/run')) {
        return reply({
          account_id: ACCOUNT_ID,
          outcome: 'confirmed',
          checked_in: true,
          reason: null,
          capability: view().capability,
          plan: view().plan,
          occurrence: confirmed,
        });
      }
      if (url.endsWith('/schedule')) {
        expect(method).toBe('PUT');
        const body = JSON.parse(String(init?.body));
        expect(body.auto_enabled).toBe(false);
        expect(body.expected_plan_revision).toBe(0);
        return reply({
          account: view({
            plan: { ...view().plan, exists: true, revision: 1, cron: body.cron, timezone: body.timezone },
          }),
        });
      }
      detailCalls += 1;
      return reply({
        account: view({ latest: detailCalls > 1 ? confirmed : null, history_count: detailCalls > 1 ? 1 : 0 }),
        history: detailCalls > 1 ? [{ seq: 1, at_utc_ms: 1_800_000_000_500, trigger: 'manual', occurrence_day: '2026-12-18', outcome: 'confirmed', detail: null, actor: 'admin' }] : [],
      });
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginAccountCheckin accountId={ACCOUNT_ID} />);
    fireEvent.click(screen.getByRole('button', { name: '上游签到' }));
    await screen.findByText('插件声明支持签到（checkin.claim）。');
    const toggle = screen.getByRole('switch', { name: '自动签到' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: '手动签到' }));
    await screen.findByText('已确认签到成功。');
    const runCall = fetch.mock.calls.find(([url]) => String(url).endsWith('/run'));
    expect(JSON.parse(String(runCall?.[1]?.body))).toEqual({ expected_account_revision: 1 });
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/run'))).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '保存签到计划' }));
    await waitFor(() => {
      expect(fetch.mock.calls.some(([url, init]) => String(url).endsWith('/schedule') && init?.method === 'PUT')).toBe(true);
    });
    expect(screen.getByText('签到计划已保存。')).toBeTruthy();
    const historySection = screen.getByText(/签到历史/).closest('details')!;
    expect(within(historySection).getByText(/已确认签到成功/)).toBeTruthy();
  });

  it('verifies an indeterminate result without dispatching or reporting check-in success', async () => {
    const unconfirmed = {
      occurrence_day: '2026-12-18',
      due_utc_ms: 1_800_000_000_000,
      trigger: 'manual',
      status: 'indeterminate',
      claimed_utc_ms: 1_800_000_000_000,
      started_utc_ms: 1_800_000_000_000,
      finished_utc_ms: null,
      verification: null,
    };
    let verified = false;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/verify')) {
        expect(init?.method).toBe('POST');
        verified = true;
        return reply({
          account_id: ACCOUNT_ID,
          outcome: 'verification_recorded',
          verification: 'checked_in',
          checked_in: false,
          reason: null,
          capability: view().capability,
          plan: view().plan,
          occurrence: { ...unconfirmed, verification: { outcome: 'checked_in', at_utc_ms: 1_800_000_001_000 } },
        });
      }
      return reply({
        account: view({
          latest: verified
            ? { ...unconfirmed, verification: { outcome: 'checked_in', at_utc_ms: 1_800_000_001_000 } }
            : unconfirmed,
          history_count: verified ? 1 : 0,
        }),
        history: verified
          ? [{ seq: 1, at_utc_ms: 1_800_000_001_000, trigger: 'manual', occurrence_day: '2026-12-18', outcome: 'verified', detail: 'checked_in', actor: null }]
          : [],
      });
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginAccountCheckin accountId={ACCOUNT_ID} />);
    fireEvent.click(screen.getByRole('button', { name: '上游签到' }));
    await screen.findByRole('button', { name: '核对上游状态（不补签）' });
    fireEvent.click(screen.getByRole('button', { name: '核对上游状态（不补签）' }));
    await screen.findByText('状态查询：上游显示今日已签到（仅核对记录，未重新派发，不计为新签到成功）。');
    expect(screen.getByText(/仅核对，未重派/)).toBeTruthy();
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/run'))).toBe(false);
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/verify'))).toHaveLength(1);
  });

  it('reports an unavailable host as not checked in', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/run')) {
        return reply({
          account_id: ACCOUNT_ID,
          outcome: 'runtime_unavailable',
          checked_in: false,
          reason: 'checkin_host_unavailable',
          capability: view().capability,
          plan: view().plan,
          occurrence: null,
        });
      }
      return reply({ account: view(), history: [] });
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginAccountCheckin accountId={ACCOUNT_ID} />);
    fireEvent.click(screen.getByRole('button', { name: '上游签到' }));
    await screen.findByRole('button', { name: '手动签到' });
    fireEvent.click(screen.getByRole('button', { name: '手动签到' }));
    await screen.findByText('运行器未就绪，未发起签到（不视为成功）。');
  });

  it('shows check-in, claims, tasks and status-query capabilities separately (WorkBuddy CN)', async () => {
    const capability = {
      state: 'supported',
      reason: 'provider_declares_checkin',
      method: 'checkin.claim',
      declared: { checkin: true, claims: true, tasks: true },
      claims: true,
      tasks: true,
      status_query: true,
    };
    const fetch = vi.fn(async () => reply({ account: view({ capability }), history: [] }));
    vi.stubGlobal('fetch', fetch);
    render(<PluginAccountCheckin accountId={ACCOUNT_ID} />);
    fireEvent.click(screen.getByRole('button', { name: '上游签到' }));
    await screen.findByText('插件声明支持签到（checkin.claim）。');
    expect(screen.getByText('任务能力：支持（tasks.v1）。')).toBeTruthy();
    expect(screen.getByText('积分/奖励领取：支持（不等于签到）。')).toBeTruthy();
    expect(screen.getByText('状态查询：支持（只读，不等于签到）。')).toBeTruthy();
    expect(screen.getByRole('button', { name: '手动签到' })).toBeTruthy();
  });

  it('shows claims-only plugins as unsupported check-in with explicit task/claim/status lines (WorkBuddy intl)', async () => {
    const capability = {
      state: 'unsupported',
      reason: 'claims_only_not_checkin',
      method: null,
      declared: { checkin: false, claims: true, tasks: false },
      claims: true,
      tasks: false,
      status_query: true,
    };
    const fetch = vi.fn(async () => reply({ account: view({ capability }), history: [] }));
    vi.stubGlobal('fetch', fetch);
    render(<PluginAccountCheckin accountId={ACCOUNT_ID} />);
    fireEvent.click(screen.getByRole('button', { name: '上游签到' }));
    await screen.findByText('不支持签到：插件仅声明积分/奖励领取，不提供每日签到。');
    expect(screen.getByText('任务能力：不支持。')).toBeTruthy();
    expect(screen.getByText('积分/奖励领取：支持（不等于签到）。')).toBeTruthy();
    expect(screen.getByText('状态查询：支持（只读，不等于签到）。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '手动签到' })).toBeNull();
  });

  it('shows manifest tasks-only plugins as unsupported check-in and never offers run', async () => {
    const capability = {
      state: 'unsupported',
      reason: 'tasks_only_not_checkin',
      method: null,
      declared: null,
      claims: false,
      tasks: true,
      status_query: false,
    };
    const fetch = vi.fn(async () => reply({ account: view({ capability }), history: [] }));
    vi.stubGlobal('fetch', fetch);
    render(<PluginAccountCheckin accountId={ACCOUNT_ID} />);
    fireEvent.click(screen.getByRole('button', { name: '上游签到' }));
    await screen.findByText('不支持签到：插件仅声明任务能力（tasks.v1），不提供每日签到。');
    expect(screen.getByText('任务能力：支持（tasks.v1）。')).toBeTruthy();
    expect(screen.getByText('积分/奖励领取：不支持。')).toBeTruthy();
    expect(screen.getByText('状态查询：不支持。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '手动签到' })).toBeNull();
    expect(screen.getByRole('switch', { name: '自动签到' }).hasAttribute('disabled')).toBe(true);
  });

  it('shows unified derived status and never presents unsupported history as success or failure', async () => {
    const capability = {
      state: 'unsupported',
      reason: 'provider_declares_no_checkin',
      method: null,
      declared: null,
    };
    const latest = {
      occurrence_day: '2026-12-19',
      due_utc_ms: 1,
      trigger: 'manual',
      status: 'confirmed',
      claimed_utc_ms: 1,
      started_utc_ms: null,
      finished_utc_ms: null,
      verification: null,
    };
    const fetch = vi.fn(async () => reply({ account: view({ capability, latest }), history: [] }));
    vi.stubGlobal('fetch', fetch);
    render(<PluginAccountCheckin accountId={ACCOUNT_ID} />);
    fireEvent.click(screen.getByRole('button', { name: '上游签到' }));
    await screen.findByText('不支持签到：插件声明不提供签到。');
    const status = document.querySelector('[data-checkin-status="unsupported"]');
    expect(status?.textContent).toContain('不适用');
    expect(status?.textContent).toContain('不适用签到（能力未确认或不支持）');
    expect(screen.queryByText('已确认签到成功')).toBeNull();
    expect(screen.queryByText('上游拒绝')).toBeNull();
    expect(screen.queryByRole('button', { name: '手动签到' })).toBeNull();
  });

  it('shows manifest-declared check-in support and unmapped provider account refusal', async () => {
    const capability = {
      state: 'supported',
      reason: 'manifest_declares_checkin',
      method: 'checkin.claim',
      declared: null,
      claims: false,
      tasks: true,
      status_query: true,
    };
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/run')) {
        return reply({
          account_id: ACCOUNT_ID,
          outcome: 'ineligible',
          checked_in: false,
          reason: 'provider_account_unavailable',
          capability,
          plan: view().plan,
          occurrence: null,
        });
      }
      return reply({ account: view({ capability }), history: [] });
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginAccountCheckin accountId={ACCOUNT_ID} />);
    fireEvent.click(screen.getByRole('button', { name: '上游签到' }));
    await screen.findByText('插件清单声明支持签到（checkin.claim）。');
    fireEvent.click(screen.getByRole('button', { name: '手动签到' }));
    await screen.findByText('供应账号尚未绑定或不可用，未发起签到。');
  });

  it('shows captcha as manual without auto-solve, retry or continue controls', async () => {
    const captcha = {
      occurrence_day: '2026-12-20',
      due_utc_ms: 1_800_000_000_000,
      trigger: 'manual',
      status: 'captcha',
      claimed_utc_ms: 1_800_000_000_000,
      started_utc_ms: 1_800_000_000_000,
      finished_utc_ms: 1_800_000_000_500,
      verification: null,
    };
    const fetch = vi.fn(async () => reply({
      account: view({ latest: captcha, history_count: 1 }),
      history: [{ seq: 1, at_utc_ms: 1_800_000_000_500, trigger: 'manual', occurrence_day: '2026-12-20', outcome: 'captcha', detail: null, actor: 'admin' }],
    }));
    vi.stubGlobal('fetch', fetch);
    render(<PluginAccountCheckin accountId={ACCOUNT_ID} />);
    fireEvent.click(screen.getByRole('button', { name: '上游签到' }));
    await waitFor(() => expect(document.querySelector('[data-checkin-status="manual"]')).toBeTruthy());
    expect(document.querySelector('[data-checkin-status="manual"]')?.textContent).toContain('待人工处理');
    expect(screen.getAllByText(/需人工处理（人机验证）/).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /核对上游状态/ })).toBeNull();
    expect(screen.queryByText(/继续执行/)).toBeNull();
    expect(screen.queryByText(/自动重试/)).toBeNull();
  });

  it('omits empty live-region notice and calls onChanged after manual check-in and schedule save', async () => {
    const onChanged = vi.fn();
    const confirmed = {
      occurrence_day: '2026-12-23', due_utc_ms: 1_800_000_000_000, trigger: 'manual',
      status: 'confirmed', claimed_utc_ms: 1_800_000_000_000, started_utc_ms: 1_800_000_000_000,
      finished_utc_ms: 1_800_000_000_500, verification: null,
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/run')) {
        return reply({
          account_id: ACCOUNT_ID, outcome: 'confirmed', checked_in: true, reason: null,
          capability: view().capability, plan: view().plan, occurrence: confirmed,
        });
      }
      if (url.endsWith('/schedule') && init?.method === 'PUT') {
        return reply({ account: view({ plan: { ...view().plan, exists: true, revision: 1 } }) });
      }
      return reply({ account: view(), history: [] });
    }));
    render(<PluginAccountCheckin accountId={ACCOUNT_ID} onChanged={onChanged} />);
    fireEvent.click(screen.getByRole('button', { name: '上游签到' }));
    await screen.findByRole('button', { name: '手动签到' });
    // No empty aria-live notice paragraph before any action
    expect(document.querySelector('p[role="status"][aria-live="polite"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '手动签到' }));
    await screen.findByText('已确认签到成功。');
    expect(onChanged).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '保存签到计划' }));
    await screen.findByText('签到计划已保存。');
    expect(onChanged).toHaveBeenCalledTimes(2);
  });
});
