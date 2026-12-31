import { describe, expect, it, vi } from 'vitest';

vi.mock('../../api/auth-session', () => ({
  authHeaders: () => ({}),
  handleUnauthorized: () => {},
}));
const pluginCenterMocks = vi.hoisted(() => ({ listPluginSources: vi.fn(), listPluginInstalls: vi.fn() }));
vi.mock('../../api/pluginCenter', () => pluginCenterMocks);
const pluginPreviewMocks = vi.hoisted(() => ({ listPluginSourceLocks: vi.fn() }));
vi.mock('../../api/pluginPreview', async importOriginal => ({
  ...(await importOriginal<typeof import('../../api/pluginPreview')>()),
  listPluginSourceLocks: pluginPreviewMocks.listPluginSourceLocks,
}));

import {
  applyAccountSorting, applyProviderAccountSorting, exportAccountFiles, getAccountSorting, getProviderGroups,
  getUsageSnapshot, listProviderAccounts, moveAccount, probeRevealCredentials, refreshExpiringAccounts,
  refreshProviderAccount, revealCredentials, saveAccountSorting, saveProviderGroups, selectAccountIds,
} from './api';

const ok = (data: unknown) => Promise.resolve(new Response(JSON.stringify({ success: true, data }), { status: 200 }));
const sha = 'a'.repeat(64);
const id1 = '00000000-0000-4000-8000-000000000001';
const receipt = {
  id: id1, tenant_id: 'default', channel_id: 'codearts-cn', provider: 'CodeArts',
  source_lock: { id: 'agent2api-wasm-codearts', version: '0.1.0', target: 'wasm32-unknown-unknown', catalog_sha256: sha, archive_sha256: sha, archive_bytes: 1024 },
  revision: 3, generation: 1, status: 'active',
  credential: { present: true, version: 1, updated_at_ms: 1, expires_at_ms: null },
  dispatch: { eligible: true, reason: 'eligible', tenant_id: 'default', account_id: id1, channel_id: 'codearts-cn', provider: 'CodeArts', generation: 1 },
  login_session: null, created_at_ms: 1, updated_at_ms: 2,
};
const signal = () => new AbortController().signal;

describe('provider account A2A-extended api (accounts-api contract)', () => {
  it('refreshProviderAccount posts expected_revision and rejects a different id', async () => {
    const fetchMock = vi.fn(() => ok({ account: receipt }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(refreshProviderAccount(signal(), { id: id1, revision: 3 })).resolves.toMatchObject({ id: id1 });
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ expected_revision: 3 });
    vi.stubGlobal('fetch', vi.fn(() => ok({ account: { ...receipt, id: '00000000-0000-4000-8000-000000000099' } })));
    await expect(refreshProviderAccount(signal(), { id: id1, revision: 3 })).rejects.toThrow();
  });

  it('refreshExpiringAccounts returns per-item outcomes and summary', async () => {
    vi.stubGlobal('fetch', vi.fn(() => ok({
      results: [{ id: id1, ok: true, account: receipt }, { id: 'x', ok: false, error: 'runner_unavailable' }],
      candidates: 2, refreshed: 1, failed: 1, window_ms: 86_400_000,
    })));
    const result = await refreshExpiringAccounts(signal());
    expect(result).toMatchObject({ candidates: 2, refreshed: 1, failed: 1, windowMs: 86_400_000 });
    expect(result.results[1]).toEqual({ id: 'x', ok: false, error: 'runner_unavailable' });
  });

  it('rejects inconsistent, repeated or unsupported expiring-token receipts', async () => {
    const item = { id: id1, ok: true, account: receipt };
    const valid = { results: [item], candidates: 1, refreshed: 1, failed: 0, window_ms: 86_400_000 };
    for (const patch of [
      { results: [] }, { refreshed: 0, failed: 1 }, { candidates: -1 }, { window_ms: 0 },
      { results: [item, item], candidates: 2, refreshed: 2 },
      { results: [{ ...item, account: { ...receipt, credential: { ...receipt.credential, version: 8 } } }] },
    ]) {
      vi.stubGlobal('fetch', vi.fn(() => ok({ ...valid, ...patch })));
      await expect(refreshExpiringAccounts(signal())).rejects.toThrow('Invalid refresh-expiring receipt');
    }
  });

  it('exportAccountFiles requires confirm and validates format', async () => {
    const fetchMock = vi.fn(() => ok({
      format: 'aigx-provider-accounts/v1', account_count: 1,
      accounts: [{ id: id1, provider: 'CodeArts', credential: 'secret', exported_at_ms: 5 }], exported_at_ms: 5,
    }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await exportAccountFiles(signal(), { id: id1 });
    expect(result.accounts[0].credential).toBe('secret');
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ confirm: true, id: id1 });
    vi.stubGlobal('fetch', vi.fn(() => ok({ format: 'other', accounts: [] })));
    await expect(exportAccountFiles(signal(), { id: id1 })).rejects.toThrow();
  });

  it('probe + reveal credentials follow the two-step contract', async () => {
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => ok({ requiresPassword: false, requiresConfirm: true }))
      .mockImplementationOnce(() => ok({ id: id1, provider: 'CodeArts', fields: [{ key: 'credential', label: 'Credential', value: 'tok' }] }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(probeRevealCredentials(signal(), id1)).resolves.toEqual({ requiresPassword: false, requiresConfirm: true });
    await expect(revealCredentials(signal(), id1)).resolves.toMatchObject({ id: id1, fields: [{ key: 'credential', value: 'tok' }] });
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ probe: true });
    expect(JSON.parse(String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body))).toEqual({ confirm: true });
  });

  it('moveAccount posts direction and returns the reordered accounts', async () => {
    const fetchMock = vi.fn(() => ok({ accounts: [receipt] }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(moveAccount(signal(), id1, 'up')).resolves.toHaveLength(1);
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ direction: 'up' });
  });

  it('getUsageSnapshot distinguishes persisted readings from never-queried', async () => {
    vi.stubGlobal('fetch', vi.fn(() => ok({ at: null, results: [] })));
    await expect(getUsageSnapshot(signal())).resolves.toEqual({ at: null, results: [] });
    vi.stubGlobal('fetch', vi.fn(() => ok({
      at: 1_700_000_000_000,
      results: [{ account_id: id1, provider: 'CodeArts', supported: true, fields: { balance: 12, unit: 'USD' } }],
    })));
    await expect(getUsageSnapshot(signal())).resolves.toMatchObject({
      at: 1_700_000_000_000,
      results: [{ account_id: id1, supported: true, fields: { balance: 12, unit: 'USD' } }],
    });
  });

  it('selectAccountIds and listProviderAccounts support filter query params', async () => {
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => ok({ ids: [id1], total: 1 }))
      .mockImplementationOnce(() => ok({ accounts: [receipt], total: 1, matched_ids: [id1], summary: { total: 1 } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(selectAccountIds(signal(), { status: 'active', q: 'wb' })).resolves.toEqual({ ids: [id1], total: 1 });
    const list = await listProviderAccounts(signal(), { status: 'active', limit: 50, offset: 0 });
    expect(list.total).toBe(1);
    expect(list.matchedIds).toEqual([id1]);
    expect((fetchMock.mock.calls[1] as unknown as [string])[0]).toContain('status=active');
  });

  it('sorting get/save/apply validate shapes and reject unsupported keys in response', async () => {
    const sorting = {
      provider_order: ['CodeArts'], account_order: { CodeArts: [id1] },
      rules: { revision: 2, rules: { CodeArts: [{ key: 'priority', direction: 'asc', enabled: true }] }, unsupported_keys: ['balance', 'credit'] },
    };
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => ok(sorting))
      .mockImplementationOnce(() => ok(sorting))
      .mockImplementationOnce(() => ok({ accounts: [receipt], report: { mode: 'rules_enforced' } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(getAccountSorting(signal())).resolves.toMatchObject({ provider_order: ['CodeArts'], rules: { revision: 2 } });
    await saveAccountSorting(signal(), { expected_revision: 2, provider: 'CodeArts', rules: null });
    expect((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].method).toBe('PUT');
    await expect(applyAccountSorting(signal())).resolves.toMatchObject({ accounts: [receipt] });
  });

  it('applies only the reviewed provider and rejects ambiguous receipts without global fallback', async () => {
    const fetchMock = vi.fn().mockImplementationOnce(() => ok({ provider: 'Alpha', revision: 4, order: ['b', 'a'] }))
      .mockImplementationOnce(() => ok({ provider: 'Alpha', revision: 4, order: ['a','a'] }))
      .mockImplementationOnce(() => ok({ provider: 'Beta', revision: 4, order: ['a','b'] }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(applyProviderAccountSorting(signal(), 'Alpha', 4, ['a','b'])).resolves.toEqual(['b','a']);
    for (let i = 0; i < 2; i++) await expect(applyProviderAccountSorting(signal(), 'Alpha', 4, ['a','b'])).rejects.toThrow('Invalid');
    for (const call of fetchMock.mock.calls as unknown as [string, RequestInit][]) {
      expect(call[0]).toMatch(/sorting\/apply-provider$/);
      expect(JSON.parse(String(call[1].body))).toEqual({ provider: 'Alpha', expected_revision: 4, expected_members: ['a','b'] });
    }
  });

  it('provider groups round-trip with color/name validation', async () => {
    const groups = { groups: [{ id: 'g1', name: '主力', color: 'blue' }], assignments: { CodeArts: 'g1' } };
    vi.stubGlobal('fetch', vi.fn(() => ok(groups)));
    await expect(getProviderGroups(signal())).resolves.toEqual(groups);
    await expect(saveProviderGroups(signal(), groups)).resolves.toEqual(groups);
  });
});
