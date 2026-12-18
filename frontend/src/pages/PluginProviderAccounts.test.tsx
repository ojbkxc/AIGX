import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PluginProviderAccounts from './PluginProviderAccounts';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (value: string) => value }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); (window as unknown as Record<string, unknown>).__pluginChallenge = undefined; });

const source = {
  id: 'agent2api-wasm-atomcode', version: '0.1.0-beta.2', target: 'wasm32-unknown-unknown',
  catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 1234,
};
const pendingId = '00000000-0000-4000-8000-000000000011';
const activeId = '00000000-0000-4000-8000-000000000012';
const disabledId = '00000000-0000-4000-8000-000000000013';
const revokedId = '00000000-0000-4000-8000-000000000014';
const sessionId = '00000000-0000-4000-8000-000000000021';

function account(id: string, tenant: string, overrides: Record<string, unknown> = {}) {
  const base = {
    id, tenant_id: tenant, channel_id: `channel-${tenant}`, provider: 'provider-a', source_lock: source,
    revision: 1, generation: 1, status: 'pending_login',
    credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null },
    dispatch: {
      eligible: false, reason: 'login_pending', tenant_id: tenant, account_id: id,
      channel_id: `channel-${tenant}`, provider: 'provider-a', generation: 1,
    },
    login_session: null,
    created_at_ms: 1000, updated_at_ms: 1000,
  };
  return { ...base, ...overrides };
}

function active(id: string, tenant: string, revision = 2, generation = 2) {
  return account(id, tenant, {
    revision, generation, status: 'active',
    credential: { present: true, version: generation, updated_at_ms: 1200, expires_at_ms: null },
    dispatch: {
      eligible: true, reason: 'eligible', tenant_id: tenant, account_id: id,
      channel_id: `channel-${tenant}`, provider: 'provider-a', generation,
    },
  });
}

function disabled(id: string, tenant: string) {
  return account(id, tenant, {
    revision: 3, generation: 2, status: 'disabled',
    credential: { present: true, version: 2, updated_at_ms: 1200, expires_at_ms: null },
    dispatch: {
      eligible: false, reason: 'account_disabled', tenant_id: tenant, account_id: id,
      channel_id: `channel-${tenant}`, provider: 'provider-a', generation: 2,
    },
  });
}

function revoked(id: string, tenant: string) {
  return account(id, tenant, {
    revision: 3, generation: 3, status: 'revoked',
    dispatch: {
      eligible: false, reason: 'account_revoked', tenant_id: tenant, account_id: id,
      channel_id: `channel-${tenant}`, provider: 'provider-a', generation: 3,
    },
  });
}

function ok(data: unknown) {
  return { ok: true, status: 200, json: async () => ({ success: true, data }) };
}

describe('plugin provider accounts', () => {
  it('shows server-side status and renders challenges as inert text', async () => {
    const session = {
      id: sessionId, kind: 'login', phase: 'pending', expected_revision: 1, expected_generation: 1,
      created_at_ms: 1100, expires_at_ms: 61100,
      challenge: {
        kind: 'form', instructions: 'Approve <b>device</b><script>window.__pluginChallenge=1</script>',
        fields: [{ name: 'otp', label: 'One-time code', secret: true, required: true }],
      },
      failure_code: null,
    };
    const pending = account(pendingId, 'tenant-a', { login_session: session });
    const activeRow = active(activeId, 'tenant-b');
    const disabledRow = disabled(disabledId, 'tenant-c');
    const revokedRow = revoked(revokedId, 'tenant-d');
    let accounts = [pending, activeRow, disabledRow, revokedRow];
    const fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith(`/sessions/${sessionId}/cancel`)) {
        expect(JSON.parse(String(init.body))).toEqual({ expected_revision: 1 });
        accounts = [account(pendingId, 'tenant-a'), activeRow, disabledRow, revokedRow];
        return ok({ session: { ...session, phase: 'cancelled' } });
      }
      return ok({ accounts });
    });
    vi.stubGlobal('fetch', fetch);
    const { container } = render(<PluginProviderAccounts />);
    const pendingRow = (await screen.findByText(pendingId)).closest('li')!;
    const activeElement = screen.getByText(activeId).closest('li')!;
    const disabledElement = screen.getByText(disabledId).closest('li')!;
    const revokedElement = screen.getByText(revokedId).closest('li')!;

    expect(within(pendingRow).getByText('待登录')).toBeTruthy();
    expect(within(pendingRow).getByText('Approve <b>device</b><script>window.__pluginChallenge=1</script>')).toBeTruthy();
    expect(within(pendingRow).getByText(/One-time code/)).toBeTruthy();
    expect(container.querySelector('script')).toBeNull();
    expect((window as unknown as Record<string, unknown>).__pluginChallenge).toBeUndefined();
    expect(container.innerHTML).not.toContain('enc1:');

    expect(within(pendingRow).getByRole('button', { name: '授权登录' })).toBeTruthy();
    expect(within(pendingRow).getByRole('button', { name: '取消登录' })).toBeTruthy();
    expect(within(pendingRow).queryByRole('button', { name: '续期' })).toBeNull();
    expect(within(pendingRow).queryByRole('button', { name: '停用' })).toBeNull();

    expect(within(activeElement).getByText('已授权')).toBeTruthy();
    expect(within(activeElement).getByRole('button', { name: '续期' })).toBeTruthy();
    expect(within(activeElement).getByRole('button', { name: '停用' })).toBeTruthy();
    expect(within(activeElement).queryByRole('button', { name: '启用' })).toBeNull();

    expect(within(disabledElement).getByText('已停用')).toBeTruthy();
    expect(within(disabledElement).getByRole('button', { name: '启用' })).toBeTruthy();
    expect(within(disabledElement).queryByRole('button', { name: '停用' })).toBeNull();

    expect(within(revokedElement).getByText('已撤销')).toBeTruthy();
    expect(within(revokedElement).queryByRole('button')).toBeNull();

    fireEvent.click(within(pendingRow).getByRole('button', { name: '取消登录' }));
    await waitFor(() => expect(screen.getByText('登录会话已取消。')).toBeTruthy());
    expect(fetch).toHaveBeenCalledWith(
      `/api/plugins/provider-accounts/${pendingId}/sessions/${sessionId}/cancel`,
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('reports the runner blocker honestly and drives disable, enable and revoke', async () => {
    let current = active(activeId, 'tenant-a');
    const fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/renew')) {
        return { ok: false, status: 409, json: async () => ({ success: false, error: 'runner unavailable', blockers: ['runner_unavailable'] }) };
      }
      if (init?.method === 'POST' && url.endsWith('/disable')) {
        expect(JSON.parse(String(init.body))).toEqual({ expected_revision: 2 });
        current = disabled(activeId, 'tenant-a');
        return ok({ account: current });
      }
      if (init?.method === 'POST' && url.endsWith('/enable')) {
        expect(JSON.parse(String(init.body))).toEqual({ expected_revision: 3 });
        current = active(activeId, 'tenant-a', 4, 2);
        return ok({ account: current });
      }
      if (init?.method === 'POST' && url.endsWith('/revoke')) {
        expect(JSON.parse(String(init.body))).toEqual({ expected_revision: 4 });
        current = revoked(activeId, 'tenant-a');
        return ok({ account: current });
      }
      return ok({ accounts: [current] });
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginProviderAccounts />);
    await screen.findByText(activeId);

    fireEvent.click(screen.getByRole('button', { name: '续期' }));
    await waitFor(() => expect(screen.getByText('运行器尚未就绪，无法续期账号授权。')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '停用' }));
    await waitFor(() => expect(screen.getByText('账号已停用，新派发资格已取消。')).toBeTruthy());
    await screen.findByRole('button', { name: '启用' });

    fireEvent.click(screen.getByRole('button', { name: '启用' }));
    await waitFor(() => expect(screen.getByText('账号已重新启用。')).toBeTruthy());
    await screen.findByRole('button', { name: '停用' });

    fireEvent.click(screen.getByRole('button', { name: '撤销上游账号' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '撤销上游账号' }));
    await waitFor(() => expect(screen.getByText('账号已撤销，服务端凭据已销毁。')).toBeTruthy());
    await waitFor(() => expect(screen.queryByRole('button', { name: '授权登录' })).toBeNull());
    expect(screen.getByText('已撤销')).toBeTruthy();
  });

  it('rejects inconsistent dispatch receipts instead of rendering them', async () => {
    const bad = active(activeId, 'tenant-a');
    bad.dispatch = { ...bad.dispatch, eligible: false, reason: 'eligible' };
    const fetch = vi.fn(async () => ok({ accounts: [bad] }));
    vi.stubGlobal('fetch', fetch);
    render(<PluginProviderAccounts />);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByText('无法读取插件账号。')).toBeTruthy();
  });
});
