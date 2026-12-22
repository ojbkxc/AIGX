import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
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
  it.each([true, false])('requires explicit exact account mapping and validates the receipt (match=%s)', async match => {
    const mismatched = { ...source, archive_sha256: 'c'.repeat(64) };
    const instance_id = '00000000-0000-4000-8000-000000000099';
    const pre = (id: string, lock = source) => ({
      id, instance_id, status: 'pre_enrolled', runtime_authorized: false, revision: 1, source_lock: lock,
    });
    const existing = account(activeId, 'tenant-a', { pre_enroll_account_id: disabledId });
    const legacy = account(revokedId, 'tenant-a');
    const newId = '00000000-0000-4000-8000-000000000029';
    const desiredReceipt = account(newId, 'default', { pre_enroll_account_id: pendingId });
    let created = false;
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      switch (path) {
        case '/api/plugins/provider-accounts':
          if (init?.method === 'POST') {
            created = match;
            return ok({ account: match ? desiredReceipt : { ...desiredReceipt, pre_enroll_account_id: revokedId } });
          }
          return ok({ accounts: [existing, legacy, ...(created ? [desiredReceipt] : [])] });
        case '/api/plugins/package/source-locks':
          return ok({ mode: 'offline_source_evidence', locks: [source, mismatched] });
        case '/api/channels?channel_type=plugin':
          return ok([{ id: 'channel-default', channel_type: 'plugin', plugin_provider: 'provider-a' },
            { id: 'channel-other', channel_type: 'plugin', plugin_provider: 'provider-b' }]);
        case '/api/plugins/accounts/pre-enrollments':
          return ok({ accounts: [
            pre(pendingId), pre(disabledId), { ...pre(revokedId), status: 'revoked', revision: 2 },
          ] });
        default: throw new Error(`Unexpected request: ${path}`);
      }
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginProviderAccounts />);
    expect(within((await screen.findByText(revokedId)).closest('li')!).getByText('未关联模型目录')).toBeTruthy();
    expect(fetch.mock.calls).toHaveLength(1);
    fireEvent.click(await screen.findByRole('button', { name: '绑定供应渠道' }));
    const channel = await screen.findByRole('combobox', { name: '插件供应渠道' }) as HTMLSelectElement;
    const lock = screen.getByRole('combobox', { name: '已记录的原包来源' }) as HTMLSelectElement;
    const catalog = screen.getByRole('combobox', { name: '模型目录预登记' }) as HTMLSelectElement;
    const save = screen.getByRole('button', { name: '保存绑定' }) as HTMLButtonElement;
    fireEvent.change(channel, { target: { value: '0' } });
    fireEvent.change(lock, { target: { value: '0' } });
    expect(Array.from(catalog.options).map(option => option.value)).toEqual(['', pendingId]);
    expect(catalog.value).toBe('');
    expect(save.disabled).toBe(true);
    fireEvent.change(catalog, { target: { value: pendingId } });
    fireEvent.change(channel, { target: { value: '1' } });
    expect(catalog.value).toBe('');
    fireEvent.change(channel, { target: { value: '0' } });
    fireEvent.change(catalog, { target: { value: pendingId } });
    fireEvent.change(lock, { target: { value: '1' } });
    expect(catalog.value).toBe('');
    expect(screen.getByText('没有未关联且与选定原包完全匹配的预登记。')).toBeTruthy();
    expect(save.disabled).toBe(true);
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    fireEvent.change(lock, { target: { value: '0' } });
    fireEvent.change(catalog, { target: { value: pendingId } });
    fireEvent.click(save);
    await screen.findByText(match ? '账号已关联模型目录，尚未完成授权登录。' : '无法确认操作结果，请先核对列表再试。');
    const writes = fetch.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(writes.map(([path, init]) => [path, JSON.parse(String(init?.body))])).toEqual([
      ['/api/plugins/provider-accounts', { channel_id: 'channel-default', source_lock: source,
        pre_enroll_account_id: pendingId, expected_pre_enroll_revision: 1 }],
    ]);
    if (match) {
      const row = (await screen.findByText(newId)).closest('li')!;
      expect(within(row).getByRole('link', { name: '查看此账号的模型' }).getAttribute('href'))
        .toBe(`/model-manage?tab=review&account=${pendingId}&fromProvider=${newId}`);
    } else {
      expect(screen.queryByText('账号已关联模型目录，尚未完成授权登录。')).toBeNull();
    }
  });

  it.each(['ok', 'conflict', 'wrong-credential'] as const)('repairs only the explicitly confirmed existing mapping (%s)', async outcome => {
    const prior = active(activeId, 'tenant-a');
    const targetId = '00000000-0000-4000-8000-000000000089';
    const session = { id: sessionId, kind: 'login', phase: 'pending', expected_revision: 1, expected_generation: 1,
      created_at_ms: 1100, expires_at_ms: 61100, failure_code: null,
      challenge: { kind: 'awaiting_callback', instructions: 'Awaiting authorization' } };
    const receipt = { ...prior, revision: 3, pre_enroll_account_id: targetId };
    let linked = false;
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/plugins/provider-accounts' && init?.method === 'GET') return ok({ accounts: [
        linked ? receipt : prior, revoked(revokedId, 'tenant-a'), account(pendingId, 'tenant-a', { login_session: session }),
      ] });
      if (path === `/api/plugins/provider-accounts/${activeId}/catalog/link` && init?.method === 'POST') {
        if (outcome === 'conflict') return { ok: false, status: 409, json: async () => ({}) };
        if (outcome === 'wrong-credential') return ok({ account: { ...receipt, credential: { ...prior.credential, version: 3 } } });
        linked = true;
        return ok({ account: receipt });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginProviderAccounts />);
    const row = within((await screen.findByText(activeId)).closest('li')!);
    const action = '创建并关联模型目录';
    for (const id of [pendingId, revokedId]) {
      expect(within(screen.getByText(id).closest('li')!).queryByRole('button', { name: action })).toBeNull();
    }
    fireEvent.click(row.getByRole('button', { name: action }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('为此账号创建新的私有模型目录。保留现有凭据，不会启用插件或发布模型。')).toBeTruthy();
    expect(fetch.mock.calls).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: action }));
    await screen.findByText(outcome === 'ok' ? '已关联新的私有模型目录，未发布模型。' :
      outcome === 'conflict' ? '账号已变化，请核对更新后的列表。' : '无法确认操作结果，请先核对列表再试。');
    await waitFor(() => expect(fetch.mock.calls).toHaveLength(3));
    const writes = fetch.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(writes.map(([path, init]) => [path, JSON.parse(String(init?.body))])).toEqual([
      [`/api/plugins/provider-accounts/${activeId}/catalog/link`, { expected_revision: 2 }],
    ]);
    const updatedRow = within((await screen.findByText(activeId)).closest('li')!);
    if (outcome === 'ok') {
      expect(updatedRow.getByRole('link', { name: '查看此账号的模型' }).getAttribute('href'))
        .toBe(`/model-manage?tab=review&account=${targetId}&fromProvider=${activeId}`);
      expect(updatedRow.queryByRole('button', { name: action })).toBeNull();
    } else {
      expect(updatedRow.queryByRole('link', { name: '查看此账号的模型' })).toBeNull();
    }
  });

  it('passes only this account’s pinned source lock when opening installation management', async () => {
    const fetch = vi.fn(async () => ok({ accounts: [
      account(pendingId, 'tenant-a'), account(activeId, 'tenant-b', { source_lock: { ...source, archive_sha256: 'c'.repeat(64) } }),
    ] }));
    function Destination() {
      const location = useLocation();
      return <output>{JSON.stringify({ pathname: location.pathname, search: location.search, state: location.state })}</output>;
    }
    vi.stubGlobal('fetch', fetch);
    render(<MemoryRouter initialEntries={['/channels']}><Routes>
      <Route path="/channels" element={<PluginProviderAccounts />} />
      <Route path="/plugin-installations" element={<Destination />} />
    </Routes></MemoryRouter>);
    const row = (await screen.findByText(activeId)).closest('li')!;
    const action = within(row).getByRole('button', { name: '查看插件详情' });
    expect(action.getAttribute('type')).toBe('button');
    expect(within(row).queryByRole('link', { name: '查看插件详情' })).toBeNull();
    expect(action.hasAttribute('href')).toBe(false);
    expect(fetch.mock.calls).toHaveLength(1);
    fireEvent.click(action);
    expect(JSON.parse((await screen.findByRole('status')).textContent!)).toEqual({
      pathname: '/plugin-installations', search: '',
      state: { pluginSourceLock: { ...source, archive_sha256: 'c'.repeat(64) } },
    });
    expect(fetch.mock.calls).toHaveLength(1);
  });

  it.each([{ methods: [] }, { methods: [{ method_index: 0, kind: 'future', label: 'Unknown' }] }, { methods: null }])(
    'does not start legacy login when discovery is empty, unsupported or unavailable',
    async ({ methods }) => {
      const fetch = vi.fn(async (input: unknown) => String(input).endsWith('/login-methods')
        ? (methods === null ? { ok: false, status: 404, json: async () => ({}) } : ok({ methods }))
        : ok({ accounts: [account(pendingId, 'tenant-a')] }));
      vi.stubGlobal('fetch', fetch);
      render(<PluginProviderAccounts />);
      fireEvent.click(await screen.findByRole('button', { name: '授权登录' }));
      await screen.findByText('无法确认此账号的登录方式，未开始授权。');
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        '/api/plugins/provider-accounts', `/api/plugins/provider-accounts/${pendingId}/login-methods`,
      ]);
      expect(screen.queryByRole('button', { name: '开始登录' })).toBeNull();
    },
  );

  it('reports runner_unavailable from login-methods discovery instead of a generic unknown-method notice', async () => {
    const fetch = vi.fn(async (input: unknown) => String(input).endsWith('/login-methods')
      ? { ok: false, status: 409, json: async () => ({ success: false, error: 'runner', blockers: ['runner_unavailable'] }) }
      : ok({ accounts: [account(pendingId, 'tenant-a')] }));
    vi.stubGlobal('fetch', fetch);
    render(<PluginProviderAccounts />);
    fireEvent.click(await screen.findByRole('button', { name: '授权登录' }));
    await screen.findByText('运行器尚未就绪，无法开始授权登录。');
    expect(screen.queryByText('无法确认此账号的登录方式，未开始授权。')).toBeNull();
    expect(screen.queryByRole('button', { name: '开始登录' })).toBeNull();
  });

  it('accepts login methods whose instructions are empty or at the backend character limit', async () => {
    const methods = [
      { method_index: 0, kind: 'oauth', label: 'Browser', instructions: '', manual_callback: false,
        callback_input: 'url', browser_mode: 'choice', prompts: [] },
      { method_index: 1, kind: 'api', label: 'Import', instructions: '😀'.repeat(1024), manual_callback: false,
        callback_input: 'url', prompts: [] },
    ];
    const fetch = vi.fn(async (input: unknown) => String(input).endsWith('/login-methods')
      ? ok({ methods })
      : ok({ accounts: [account(pendingId, 'tenant-a')] }));
    vi.stubGlobal('fetch', fetch);
    render(<PluginProviderAccounts />);
    fireEvent.click(await screen.findByRole('button', { name: '授权登录' }));
    expect(await screen.findByRole('button', { name: '开始登录' })).toBeTruthy();
  });

  it('isolates an unsupported challenge and only links a verified mapped account ID', async () => {
    const session = { id: sessionId, kind: 'login', phase: 'pending', expected_revision: 1, expected_generation: 1,
      created_at_ms: 1100, expires_at_ms: 61100, failure_code: null,
      challenge: { kind: 'future_device', instructions: 'secret-unsupported-payload' } };
    vi.stubGlobal('fetch', vi.fn(async () => ok({ accounts: [
      account(pendingId, 'tenant-a', { login_session: session }),
      { ...active(activeId, 'tenant-b'), pre_enroll_account_id: disabledId },
    ] })));
    render(<PluginProviderAccounts />);
    const row = (await screen.findByText(pendingId)).closest('li')!;
    expect(within(row).queryByRole('button')).toBeNull();
    expect(within(row).getByText(/当前页面不支持此登录方式/)).toBeTruthy();
    expect(screen.queryByText('secret-unsupported-payload')).toBeNull();
    expect(screen.getByRole('link', { name: '查看此账号的模型' }).getAttribute('href'))
      .toBe('/model-manage?tab=review&account=' + disabledId + '&fromProvider=' + activeId);
    expect(screen.getByRole('button', { name: '续期' })).toBeTruthy();
  });

  it('accepts A2A v3.7.4 login field keys and isolates reserved keys', async () => {
    const sessionWith = (name: string, label: string) => ({
      id: sessionId, kind: 'login', phase: 'pending', expected_revision: 1, expected_generation: 1,
      created_at_ms: 1100, expires_at_ms: 61100, failure_code: null,
      challenge: {
        kind: 'form', instructions: 'Enter device code',
        fields: [{ name, label, secret: false, required: true }],
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => ok({ accounts: [
      account(pendingId, 'tenant-a', { login_session: sessionWith('Device-Code_1', 'Device code') }),
    ] })));
    render(<PluginProviderAccounts />);
    const row = (await screen.findByText(pendingId)).closest('li')!;
    expect(within(row).getByText(/Device code/)).toBeTruthy();
    cleanup();

    vi.stubGlobal('fetch', vi.fn(async () => ok({ accounts: [
      account(pendingId, 'tenant-a', { login_session: sessionWith('__proto__', 'Reserved secret label') }),
    ] })));
    render(<PluginProviderAccounts />);
    expect(await screen.findByText('无法读取账号。')).toBeTruthy();
    expect(screen.queryByText('Reserved secret label')).toBeNull();
  });

  it.each([
    ['exact pair', disabledId, activeId, true],
    ['swapped identifiers', activeId, disabledId, false],
    ['unrelated provider', disabledId, pendingId, false],
    ['invalid catalog account', 'invalid', activeId, false],
  ] as const)('validates account navigation: %s', async (_, catalog, provider, valid) => {
    const url = window.location.href;
    try {
      window.history.replaceState({}, '', '/channels?tab=provider-accounts&catalogAccount=' + catalog + '&providerAccount=' + provider);
      vi.stubGlobal('fetch', vi.fn(async () => ok({ accounts: [
        account(pendingId, 'tenant-a'), { ...active(activeId, 'tenant-b'), pre_enroll_account_id: disabledId },
      ] })));
      render(<PluginProviderAccounts />);
      await screen.findByText('正在查看指定账号。');
      expect(!!screen.queryByText(activeId)).toBe(valid);
      expect(screen.queryByText(pendingId)).toBeNull();
      expect(!!screen.queryByText('无法唯一确认关联的账号。')).toBe(!valid);
    } finally { window.history.replaceState({}, '', url); }
  });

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
    expect(pendingRow.querySelector('img')?.getAttribute('src')).toBe('/providers/atomcode.png');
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
    expect(within(screen.getByTestId('plugin-provider-account-results')).getByText('已撤销')).toBeTruthy();
  });

  it('rejects inconsistent dispatch receipts instead of rendering them', async () => {
    const bad = active(activeId, 'tenant-a');
    bad.dispatch = { ...bad.dispatch, eligible: false, reason: 'eligible' };
    const fetch = vi.fn(async () => ok({ accounts: [bad] }));
    vi.stubGlobal('fetch', fetch);
    render(<PluginProviderAccounts />);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByText('无法读取账号。')).toBeTruthy();
  });

  it('drives server-side login form submit, poll and authorized outcomes', async () => {
    const firstSession = {
      id: sessionId, kind: 'login', phase: 'pending', expected_revision: 1, expected_generation: 1,
      created_at_ms: 1100, expires_at_ms: 61100,
      challenge: {
        kind: 'form', instructions: 'Enter one-time code <b>manually</b>',
        fields: [{ name: 'otp', label: 'One-time code', secret: true, required: true }],
      },
      failure_code: null,
    };
    const secondSession = {
      id: sessionId, kind: 'login', phase: 'pending', expected_revision: 1, expected_generation: 1,
      created_at_ms: 1100, expires_at_ms: 61100,
      challenge: {
        kind: 'awaiting_callback', instructions: 'Approve the device manually, then check again',
      },
      failure_code: null,
    };
    let current: Record<string, unknown> = account(pendingId, 'tenant-a');
    const writes: Array<{ url: string; body: unknown }> = [];
    const fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        writes.push({ url, body });
        if (url.endsWith('/login')) {
          current = account(pendingId, 'tenant-a', { login_session: firstSession });
          return ok({ outcome: 'challenge', session: firstSession });
        }
        if (url.endsWith(`/sessions/${sessionId}/step`)) {
          if (body.action === 'submit') {
            current = account(pendingId, 'tenant-a', { login_session: secondSession });
            return ok({ outcome: 'challenge', session: secondSession });
          }
          current = active(pendingId, 'tenant-a');
          return ok({ outcome: 'authorized', account: current });
        }
      }
      if (url.endsWith('/login-methods')) return ok({ methods: [{ method_index: 0, kind: 'oauth', label: 'Browser' }] });
      return ok({ accounts: [current] });
    });
    vi.stubGlobal('fetch', fetch);
    const { container } = render(<PluginProviderAccounts />);
    await screen.findByText(pendingId);
    fireEvent.click(screen.getByRole('button', { name: '授权登录' }));
    fireEvent.click(await screen.findByRole('button', { name: '开始登录' }));
    await screen.findByText('已开始授权登录，请按页面提示手动操作。');
    await screen.findByText('Enter one-time code <b>manually</b>');
    const input = screen.getByLabelText(/One-time code/) as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await screen.findByText('已提交，请按新的纯文本提示继续操作。');
    await screen.findByText('Approve the device manually, then check again');
    fireEvent.click(screen.getByRole('button', { name: '继续检查' }));
    await screen.findByText('授权登录已完成，服务端凭据已保存。');
    await screen.findByRole('button', { name: '续期' });
    expect(within(screen.getByTestId('plugin-provider-account-results')).getByText('已授权')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '提交' })).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.innerHTML).not.toContain('driver-context');
    expect(writes.map(item => [item.url, item.body])).toEqual([
      [`/api/plugins/provider-accounts/${pendingId}/login`, { expected_revision: 1, method_index: 0 }],
      [`/api/plugins/provider-accounts/${pendingId}/sessions/${sessionId}/step`, {
        expected_revision: 1, action: 'submit', form_values: { otp: '123456' },
      }],
      [`/api/plugins/provider-accounts/${pendingId}/sessions/${sessionId}/step`, {
        expected_revision: 1, action: 'poll', form_values: {},
      }],
    ]);
  });

  it.each(['expired', 'failed'] as const)('shows %s login status without stale challenge actions', async (phase) => {
    const session = {
      id: sessionId, kind: 'login', phase, expected_revision: 1, expected_generation: 1,
      created_at_ms: 1100, expires_at_ms: 61100, failure_code: phase === 'failed' ? 'login_failed' : null,
      challenge: { kind: 'awaiting_callback', instructions: 'A previous authorization has ended.' },
    };
    const fetch = vi.fn(async () => ok({ accounts: [account(pendingId, 'tenant-a', { login_session: session })] }));
    vi.stubGlobal('fetch', fetch);
    render(<PluginProviderAccounts />);
    const row = within((await screen.findByText(pendingId)).closest('li')!);
    expect(row.getByRole('status').textContent).toContain(phase === 'expired' ? '已过期' : '失败');
    expect(row.queryByLabelText(/地址栏回调地址/)).toBeNull();
    for (const name of ['继续检查', '提交回调地址', '取消登录']) {
      expect(row.queryByRole('button', { name })).toBeNull();
    }
    expect(row.getByRole('button', { name: '授权登录' })).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('submits a pasted callback URL for awaiting_callback challenges', async () => {
    const session = {
      id: sessionId, kind: 'login', phase: 'pending', expected_revision: 1, expected_generation: 1,
      created_at_ms: 1100, expires_at_ms: 61100,
      challenge: {
        kind: 'awaiting_callback',
        instructions: 'Sign in, then paste the final callback URL from the address bar.',
      },
      failure_code: null,
    };
    let current: Record<string, unknown> = account(pendingId, 'tenant-a', { login_session: session });
    const writes: Array<{ url: string; body: unknown }> = [];
    const fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        writes.push({ url, body });
        current = active(pendingId, 'tenant-a');
        return ok({ outcome: 'authorized', account: current });
      }
      return ok({ accounts: [current] });
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginProviderAccounts />);
    await screen.findByText('Sign in, then paste the final callback URL from the address bar.');
    const callbackInput = screen.getByLabelText(/地址栏回调地址/) as HTMLInputElement;
    const submit = screen.getByRole('button', { name: '提交回调地址' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(callbackInput, { target: { value: 'https://app.example/cb?code=abc&state=flow-1' } });
    fireEvent.click(submit);
    await screen.findByText('授权登录已完成，服务端凭据已保存。');
    expect(writes).toEqual([{
      url: `/api/plugins/provider-accounts/${pendingId}/sessions/${sessionId}/step`,
      body: {
        expected_revision: 1,
        action: 'callback',
        callback_url: 'https://app.example/cb?code=abc&state=flow-1',
      },
    }]);
  });

  it('applies direct authorized login and renewal receipts', async () => {
    let current: Record<string, unknown> = account(pendingId, 'tenant-a');
    let renewals = 0;
    const fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/login')) {
        expect(JSON.parse(String(init.body))).toMatchObject({ expected_revision: 1, method_index: 0 });
        current = active(pendingId, 'tenant-a');
        return ok({ outcome: 'authorized', account: current });
      }
      if (init?.method === 'POST' && url.endsWith('/renew')) {
        renewals += 1;
        expect(JSON.parse(String(init.body))).toEqual({ expected_revision: 2 });
        current = active(pendingId, 'tenant-a', 3, 3);
        return ok({ account: current });
      }
      if (url.endsWith('/login-methods')) return ok({ methods: [{ method_index: 0, kind: 'oauth', label: 'Browser' }] });
      return ok({ accounts: [current] });
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginProviderAccounts />);
    await screen.findByText(pendingId);
    fireEvent.click(screen.getByRole('button', { name: '授权登录' }));
    fireEvent.click(await screen.findByRole('button', { name: '开始登录' }));
    await screen.findByText('授权登录已完成，服务端凭据已保存。');
    fireEvent.click(await screen.findByRole('button', { name: '续期' }));
    await screen.findByText('账号授权已续期，服务端凭据版本已更新。');
    expect(renewals).toBe(1);
    expect(fetch).toHaveBeenCalledWith(
      `/api/plugins/provider-accounts/${pendingId}/renew`,
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('maps runner failure blockers to explicit notices without changing state', async () => {
    const current = active(activeId, 'tenant-a');
    const replies = [
      { status: 504, blockers: ['login_timed_out'], notice: '插件登录超时，未保存凭据。' },
      { status: 409, blockers: ['login_busy'], notice: '该账号已有进行中的插件操作，请稍候。' },
      { status: 409, blockers: ['plugin_login_failed'], notice: '插件授权失败，未保存凭据。' },
      { status: 409, blockers: ['runner_unavailable'], notice: '运行器尚未就绪，无法续期账号授权。' },
    ];
    let index = 0;
    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const reply = replies[Math.min(index, replies.length - 1)];
        index += 1;
        return {
          ok: false, status: reply.status,
          json: async () => ({ success: false, error: 'runner failure', blockers: reply.blockers }),
        };
      }
      return ok({ accounts: [current] });
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginProviderAccounts />);
    await screen.findByText(activeId);
    for (const reply of replies) {
      fireEvent.click(await screen.findByRole('button', { name: '续期' }));
      await screen.findByText(reply.notice);
    }
    expect(index).toBe(4);
    expect(within(screen.getByTestId('plugin-provider-account-results')).getByText('已授权')).toBeTruthy();
  });

  it('reports cancelled login steps and an unavailable login runner', async () => {
    const session = {
      id: sessionId, kind: 'login', phase: 'pending', expected_revision: 1, expected_generation: 1,
      created_at_ms: 1100, expires_at_ms: 61100,
      challenge: { kind: 'awaiting_authorization', instructions: 'Open the upstream page manually.' },
      failure_code: null,
    };
    const current = account(pendingId, 'tenant-a', { login_session: session });
    const fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith(`/sessions/${sessionId}/step`)) {
        expect(JSON.parse(String(init.body))).toEqual({ expected_revision: 1, action: 'poll', form_values: {} });
        return {
          ok: false, status: 409,
          json: async () => ({ success: false, error: 'cancelled', blockers: ['login_cancelled'] }),
        };
      }
      if (init?.method === 'POST' && url.endsWith('/login')) {
        return {
          ok: false, status: 409,
          json: async () => ({ success: false, error: 'runner unavailable', blockers: ['runner_unavailable'] }),
        };
      }
      if (url.endsWith('/login-methods')) return ok({ methods: [{ method_index: 0, kind: 'oauth', label: 'Browser' }] });
      return ok({ accounts: [current] });
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginProviderAccounts />);
    await screen.findByText('Open the upstream page manually.');
    fireEvent.click(screen.getByRole('button', { name: '继续检查' }));
    await screen.findByText('登录已取消，未保存凭据。');
    expect(within(screen.getByTestId('plugin-provider-account-results')).getByText('待登录')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '授权登录' }));
    fireEvent.click(await screen.findByRole('button', { name: '开始登录' }));
    await screen.findByText('运行器尚未就绪，无法开始授权登录。');
    expect(within(screen.getByTestId('plugin-provider-account-results')).getByText('待登录')).toBeTruthy();
  });

  it('renders sms challenges and sends and verifies codes', async () => {
    const config = {
      phone_label: 'Phone',
      phone_placeholder: '11 digits',
      country_codes: [{ value: '86', label: '+86 Mainland China' }],
      phone_min_length: 11,
      phone_max_length: 11,
      code_min_length: 4,
      code_max_length: 8,
      resend_after_seconds: 60,
      expires_after_seconds: 300,
    };
    const firstSession = {
      id: sessionId, kind: 'login', phase: 'pending', expected_revision: 1, expected_generation: 1,
      created_at_ms: 1100, expires_at_ms: 61100,
      challenge: {
        kind: 'sms', instructions: 'Sign in with SMS using Phone.',
        sms: {
          config, phone: '', country_code: '86', sent: false, expired: false,
          retry_after_seconds: 0, expires_in_seconds: 0, message: '',
        },
      },
      failure_code: null,
    };
    const secondSession = {
      ...firstSession,
      challenge: {
        kind: 'sms', instructions: 'Sign in with SMS using Phone.',
        sms: {
          config, phone: '13800138000', country_code: '86', sent: true, expired: false,
          retry_after_seconds: 60, expires_in_seconds: 300, message: '',
        },
      },
    };
    let current = account(pendingId, 'tenant-a', { login_session: firstSession });
    const writes: Array<{ url: string; body: unknown }> = [];
    const fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        writes.push({ url, body });
        if (body.action === 'sms_send') {
          current = account(pendingId, 'tenant-a', { login_session: secondSession });
          return ok({ outcome: 'challenge', session: secondSession });
        }
        current = active(pendingId, 'tenant-a');
        return ok({ outcome: 'authorized', account: current });
      }
      return ok({ accounts: [current] });
    });
    vi.stubGlobal('fetch', fetch);
    const { container } = render(<PluginProviderAccounts />);
    await screen.findByText('Sign in with SMS using Phone.');
    const phone = screen.getByLabelText('Phone') as HTMLInputElement;
    fireEvent.change(phone, { target: { value: '13800138000' } });
    fireEvent.click(screen.getByRole('button', { name: '发送验证码' }));
    await screen.findByText('验证码已发送，请查收短信。');
    await screen.findByText(/13800138000/);
    const code = screen.getByLabelText('验证码') as HTMLInputElement;
    fireEvent.change(code, { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: '验证登录' }));
    await screen.findByText('授权登录已完成，服务端凭据已保存。');
    expect(writes).toEqual([
      {
        url: `/api/plugins/provider-accounts/${pendingId}/sessions/${sessionId}/step`,
        body: {
          expected_revision: 1, action: 'sms_send',
          form_values: { phone: '13800138000', country_code: '86' },
        },
      },
      {
        url: `/api/plugins/provider-accounts/${pendingId}/sessions/${sessionId}/step`,
        body: {
          expected_revision: 1, action: 'sms_verify',
          form_values: { code: '123456' },
        },
      },
    ]);
    expect(container.innerHTML).not.toContain('ticket');
  });

  it('lists plugin login methods and imports credentials through the selected method', async () => {
    const methods = [
      { method_index: 0, kind: 'oauth', label: 'Browser sign-in', browser_mode: 'choice', prompts: [] },
      {
        method_index: 1, kind: 'api', label: 'Import credentials JSON',
        prompts: [{
          key: 'text', label: 'Credentials JSON', placeholder: '', secret: true, optional: false,
        }],
      },
      { method_index: 2, kind: 'desktop', label: 'Import local sign-in', browser_mode: 'none', prompts: [] },
    ];
    let current: Record<string, unknown> = account(pendingId, 'tenant-a');
    const writes: Array<{ url: string; body: unknown }> = [];
    const fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        writes.push({ url, body });
        if (url.endsWith('/import')) {
          current = active(pendingId, 'tenant-a', 2, 2);
          return ok({ outcome: 'authorized', account: current });
        }
        if (url.endsWith('/login')) {
          current = active(pendingId, 'tenant-a', 3, 3);
          return ok({ outcome: 'authorized', account: current });
        }
      }
      if (url.endsWith('/login-methods')) return ok({ methods });
      return ok({ accounts: [current] });
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginProviderAccounts />);
    await screen.findByText(pendingId);

    fireEvent.click(screen.getByRole('button', { name: '授权登录' }));
    const selector = await screen.findByLabelText('登录方式') as HTMLSelectElement;
    fireEvent.change(selector, { target: { value: '1' } });
    const credentialInput = screen.getByLabelText(/Credentials JSON/) as HTMLInputElement;
    fireEvent.change(credentialInput, { target: { value: '{"token":"x"}' } });
    fireEvent.click(screen.getByRole('button', { name: '导入凭据' }));
    await waitFor(() => expect(writes.length).toBe(1));
    await screen.findByText('凭据已导入并保存到服务端。');

    fireEvent.click(screen.getByRole('button', { name: '授权登录' }));
    const selectorAgain = await screen.findByLabelText('登录方式') as HTMLSelectElement;
    fireEvent.change(selectorAgain, { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: '导入凭据' }));
    await waitFor(() => expect(writes.length).toBe(2));

    fireEvent.click(screen.getByRole('button', { name: '授权登录' }));
    await screen.findByLabelText('登录方式');
    fireEvent.click(screen.getByRole('button', { name: '开始登录' }));
    await screen.findByText('授权登录已完成，服务端凭据已保存。');

    expect(writes).toEqual([
      {
        url: `/api/plugins/provider-accounts/${pendingId}/import`,
        body: {
          expected_revision: 1, source: 'manual', method_index: 1,
          inputs: { text: '{"token":"x"}' },
        },
      },
      {
        url: `/api/plugins/provider-accounts/${pendingId}/import`,
        body: { expected_revision: 2, source: 'desktop' },
      },
      {
        url: `/api/plugins/provider-accounts/${pendingId}/login`,
        body: { expected_revision: 2, method_index: 0 },
      },
    ]);
  });

  it('renders select options for form challenges', async () => {
    const session = {
      id: sessionId, kind: 'login', phase: 'pending', expected_revision: 1, expected_generation: 1,
      created_at_ms: 1100, expires_at_ms: 61100,
      challenge: {
        kind: 'form', instructions: 'Choose region',
        fields: [{
          name: 'region', label: 'Region', secret: false, required: true,
          options: [{ value: 'cn', label: 'China' }, { value: 'us', label: 'United States' }],
        }],
      },
      failure_code: null,
    };
    let current: Record<string, unknown> = account(pendingId, 'tenant-a', { login_session: session });
    const writes: Array<{ url: string; body: unknown }> = [];
    const fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        writes.push({ url, body: JSON.parse(String(init.body)) });
        current = active(pendingId, 'tenant-a');
        return ok({ outcome: 'authorized', account: current });
      }
      return ok({ accounts: [current] });
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginProviderAccounts />);
    await screen.findByText('Choose region');
    const select = screen.getByLabelText(/Region/) as HTMLSelectElement;
    expect(select.value).toBe('cn');
    fireEvent.change(select, { target: { value: 'us' } });
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await screen.findByText('授权登录已完成，服务端凭据已保存。');
    expect(writes).toEqual([{
      url: `/api/plugins/provider-accounts/${pendingId}/sessions/${sessionId}/step`,
      body: { expected_revision: 1, action: 'submit', form_values: { region: 'us' } },
    }]);
  });
});

describe('plugin provider account catalog summary', () => {
  const catalogId = '00000000-0000-4000-8000-000000000031';
  const catalogPath = `/api/plugins/accounts/pre-enrollments/${catalogId}/catalog`;
  const catalog = (overrides: Record<string, unknown> = {}) => ({
    account_id: catalogId, catalog_revision: 3, model_ids: ['m1', 'm2'], state: 'approved',
    approved_model_ids: ['m1'], approved_aliases: [{ alias: 'pub1', model_id: 'm1' }],
    published: true, customer_visible: true, route_eligible: true,
    published_models: [{ public_model: 'pub1', model_id: 'm1', account_id: catalogId }],
    publication_blockers: [], ...overrides,
  });

  it('shows an explicit unlinked state without requesting any catalog', async () => {
    const fetch = vi.fn(async () => ok({ accounts: [account(pendingId, 'tenant-a')] }));
    vi.stubGlobal('fetch', fetch);
    render(<PluginProviderAccounts />);
    const row = (await screen.findByText(pendingId)).closest('li')!;
    expect(within(row).getByText('未关联模型目录')).toBeTruthy();
    expect(within(row).queryByRole('button', { name: '读取模型目录摘要' })).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('loads the linked catalog on demand, deduplicates shared accounts and refreshes explicitly', async () => {
    let resolveCatalog!: (value: ReturnType<typeof ok>) => void;
    let catalogCalls = 0;
    const fetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url === '/api/plugins/provider-accounts') {
        return ok({ accounts: [
          account(pendingId, 'tenant-a', { pre_enroll_account_id: catalogId }),
          { ...active(activeId, 'tenant-b'), pre_enroll_account_id: catalogId },
        ] });
      }
      if (url === catalogPath) {
        catalogCalls += 1;
        if (catalogCalls === 1) return new Promise<ReturnType<typeof ok>>(resolve => { resolveCatalog = resolve; });
        return ok({ catalog: catalog() });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginProviderAccounts />);
    const firstRow = (await screen.findByText(pendingId)).closest('li')!;
    const secondRow = screen.getByText(activeId).closest('li')!;
    expect(catalogCalls).toBe(0);
    const buttons = screen.getAllByRole('button', { name: '读取模型目录摘要' });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[1]);
    expect(catalogCalls).toBe(1);
    expect(within(firstRow).getByText('正在读取模型目录摘要…')).toBeTruthy();
    resolveCatalog(ok({ catalog: catalog() }));
    await waitFor(() => expect(within(firstRow).getByText('已审核')).toBeTruthy());
    expect(within(firstRow).getByText('公开别名：').nextSibling?.textContent).toBe('1');
    expect(within(firstRow).getByText('已发布公开模型：').nextSibling?.textContent).toBe('1');
    expect(within(firstRow).getByRole('link', { name: 'pub1' }).getAttribute('href'))
      .toBe('/routing?tab=plugins&model=pub1&fromCatalog=' + catalogId);
    expect(within(secondRow).getByText('已审核')).toBeTruthy();
    expect(within(firstRow).queryByText('尚未暂存模型草稿。')).toBeNull();
    fireEvent.click(within(firstRow).getByRole('button', { name: '刷新目录摘要' }));
    await waitFor(() => expect(catalogCalls).toBe(2));
    await waitFor(() => expect(within(firstRow).getByText('已审核')).toBeTruthy());
  });

  it('shows an empty catalog state honestly', async () => {
    const fetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url === '/api/plugins/provider-accounts') {
        return ok({ accounts: [account(pendingId, 'tenant-a', { pre_enroll_account_id: catalogId })] });
      }
      return ok({ catalog: catalog({ catalog_revision: 0, model_ids: [], state: 'not_staged',
        approved_model_ids: [], approved_aliases: [], published: false, customer_visible: false,
        route_eligible: false, published_models: [], publication_blockers: ['not_staged'] }) });
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginProviderAccounts />);
    fireEvent.click(await screen.findByRole('button', { name: '读取模型目录摘要' }));
    expect(await screen.findByText('尚未暂存模型草稿。')).toBeTruthy();
    expect(screen.getByText('尚未暂存')).toBeTruthy();
  });

  it.each([
    [404, '未找到关联的预登记账号或模型目录。'],
    [409, '预登记账号已撤销或状态已变化，无法读取模型目录。'],
    [503, '当前部署未启用本地模型目录。'],
    [500, '无法读取模型目录摘要。'],
  ])('maps HTTP %i to an explicit catalog summary state', async (status, message) => {
    const fetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url === '/api/plugins/provider-accounts') {
        return ok({ accounts: [account(pendingId, 'tenant-a', { pre_enroll_account_id: catalogId })] });
      }
      return { ok: false, status, json: async () => ({ success: false, error: 'secret-backend-detail' }) };
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginProviderAccounts />);
    fireEvent.click(await screen.findByRole('button', { name: '读取模型目录摘要' }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByText('secret-backend-detail')).toBeNull();
  });
});
