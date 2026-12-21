import { describe, expect, it, vi } from 'vitest';

vi.mock('../../api/auth-session', () => ({
  authHeaders: () => ({}),
  handleUnauthorized: () => {},
}));
vi.mock('../../api/pluginPreview', async importOriginal => ({
  ...(await importOriginal<typeof import('../../api/pluginPreview')>()),
  listPluginSourceLocks: vi.fn(),
}));

import { batchAccounts, failureStatus, listProviderAccounts, reorderAccounts, runAccountAction, stepSession, updateAccountLabel } from './api';

const ok = (data: unknown) => Promise.resolve(new Response(JSON.stringify({ success: true, data }), { status: 200 }));
const sha = 'a'.repeat(64);
const receipt = {
  id: '00000000-0000-4000-8000-000000000001', tenant_id: 'default', channel_id: 'codearts-cn', provider: 'CodeArts',
  source_lock: { id: 'agent2api-wasm-codearts', version: '0.1.0', target: 'wasm32-unknown-unknown', catalog_sha256: sha, archive_sha256: sha, archive_bytes: 1024 },
  revision: 3, generation: 1, status: 'active',
  credential: { present: true, version: 1, updated_at_ms: 1, expires_at_ms: null },
  dispatch: { eligible: true, reason: 'eligible', tenant_id: 'default', account_id: '00000000-0000-4000-8000-000000000001', channel_id: 'codearts-cn', provider: 'CodeArts', generation: 1 },
  login_session: null, created_at_ms: 1, updated_at_ms: 2,
};

describe('provider account api', () => {
  it('listProviderAccounts returns raw accounts from the data envelope', async () => {
    vi.stubGlobal('fetch', vi.fn(() => ok({ accounts: [{ id: 'x' }] })));
    const signal = new AbortController().signal;
    await expect(listProviderAccounts(signal)).resolves.toEqual({ accounts: [{ id: 'x' }] });
  });

  it('surfaces status and blockers on error responses', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ blockers: ['runner_unavailable'] }), { status: 409 }))));
    const signal = new AbortController().signal;
    const error = await runAccountAction(signal, { id: 'x', revision: 1 }, 'renew').catch(value => value);
    expect(failureStatus(error)).toBe(409);
    expect(error.blockers).toEqual(['runner_unavailable']);
  });

  it('rejects non-envelope payloads', async () => {
    vi.stubGlobal('fetch', vi.fn(() => ok(undefined)));
    const signal = new AbortController().signal;
    await expect(listProviderAccounts(signal)).rejects.toThrow();
  });

  it('stepSession posts manual callback url for the callback action', async () => {
    const fetchMock = vi.fn(() => ok({ outcome: 'authorized', account: receipt }));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;
    await stepSession(signal, { id: receipt.id, revision: 3 }, { id: 's' }, 'callback', {}, 'https://cb');
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    expect(body).toEqual({ expected_revision: 3, action: 'callback', callback_url: 'https://cb' });
  });
});

describe('label / reorder / batch api', () => {
  it('updateAccountLabel PATCHes with expected_revision and validates the receipt', async () => {
    const fetchMock = vi.fn(() => ok({ account: receipt }));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;
    await updateAccountLabel(signal, receipt, '主力账号');
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, { method: string; body: string }];
    expect(path.endsWith(`/api/plugins/provider-accounts/${receipt.id}`)).toBe(true);
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body)).toEqual({ expected_revision: receipt.revision, label: '主力账号' });
  });

  it('reorderAccounts posts the queue and returns the ordered accounts', async () => {
    vi.stubGlobal('fetch', vi.fn(() => ok({ accounts: [receipt] })));
    const signal = new AbortController().signal;
    await expect(reorderAccounts(signal, [receipt.id])).resolves.toEqual([receipt]);
  });

  it('batchAccounts maps per-item outcomes without throwing on partial failure', async () => {
    vi.stubGlobal('fetch', vi.fn(() => ok({
      results: [
        { id: receipt.id, ok: true, account: receipt },
        { id: '00000000-0000-4000-8000-000000000002', ok: false, error: 'conflict' },
      ],
    })));
    const signal = new AbortController().signal;
    const outcomes = await batchAccounts(signal, 'disable', [{ id: receipt.id, expectedRevision: 3 }]);
    expect(outcomes).toHaveLength(2);
    expect(outcomes[0]).toMatchObject({ ok: true });
    expect(outcomes[1]).toEqual({ id: '00000000-0000-4000-8000-000000000002', ok: false, error: 'conflict' });
  });
});
