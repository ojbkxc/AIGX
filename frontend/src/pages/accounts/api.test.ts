import { describe, expect, it, vi } from 'vitest';

vi.mock('../../api/auth-session', () => ({
  authHeaders: () => ({}),
  handleUnauthorized: () => {},
}));
const pluginCenterMocks = vi.hoisted(() => ({
  listPluginSources: vi.fn(),
  listPluginInstalls: vi.fn(),
}));
vi.mock('../../api/pluginCenter', () => pluginCenterMocks);
const pluginPreviewMocks = vi.hoisted(() => ({ listPluginSourceLocks: vi.fn() }));
vi.mock('../../api/pluginPreview', async importOriginal => ({
  ...(await importOriginal<typeof import('../../api/pluginPreview')>()),
  listPluginSourceLocks: pluginPreviewMocks.listPluginSourceLocks,
}));

import {
  batchAccounts, createAccountGroup, createProviderAccount, deleteAccountGroup, deleteProviderAccount, failureStatus,
  getAccountDetailReadings, getUsageSnapshot, linkPrivateCatalog, listAccountConnections, listAccountGroups, listCreateProviders, listProviderAccounts,
  reorderAccounts, runAccountAction, stepSession, updateAccountGroup, updateAccountLabel,
} from './api';
import type { PreEnrollment } from './types';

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
  it('confirms only the same account with a newly bound private catalog and the next revision', async () => {
    const original = { ...receipt, status: 'active' as const };
    const linked = { ...original, pre_enroll_account_id: '00000000-0000-4000-8000-000000000033', revision: 4 };
    const fetchMock = vi.fn(() => ok({ account: linked }));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;
    await expect(linkPrivateCatalog(signal, original)).resolves.toEqual(linked);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/plugins/provider-accounts/' + original.id + '/catalog/link');
    expect(JSON.parse(String(init.body))).toEqual({ expected_revision: 3 });
    for (const invalid of [{ ...linked, pre_enroll_account_id:null }, { ...linked, tenant_id:'other' },
      { ...linked, revision:3 }, { ...linked, source_lock:{ ...linked.source_lock, archive_bytes:2048 } }]) {
      fetchMock.mockImplementationOnce(() => ok({ account: invalid }));
      await expect(linkPrivateCatalog(signal, original)).rejects.toThrow('Invalid private catalog link receipt');
    }
  });
  it('joins only a unique current public profile and never accepts stale or foreign identity receipts', async () => {
    const current = { ...receipt, status: 'active', credential: { ...receipt.credential, present: true } };
    const profile = { account_id: current.id, tenant_id: current.tenant_id, provider: current.provider,
      revision: current.revision, generation: current.generation, nickname: 'Alice', name: 'Provider Name', email: 'alice@example.test',
      secret: 'never-accept' };
    const signal = new AbortController().signal;
    const read = async (profiles: unknown[]) => {
      vi.stubGlobal('fetch', vi.fn(() => ok({ accounts: [current], account_profiles: profiles })));
      return (await listProviderAccounts(signal)).accounts[0];
    };
    expect(await read([profile])).toEqual({ ...current, display_profile: { nickname: 'Alice', name: 'Provider Name', email: 'alice@example.test' } });
    for (const profiles of [[{ ...profile, generation: current.generation + 1 }],
      [{ ...profile, revision: current.revision + 1 }], [{ ...profile, tenant_id: 'other' }],
      [{ ...profile, provider: 'other' }], [profile, profile], []]) {
      expect(await read(profiles)).toEqual(current);
    }
    expect(await read([{ ...profile, name: 'sk-secret', nickname: 'Bearer secret', email: 'invalid' }])).toEqual(current);
  });

  it('listProviderAccounts returns raw accounts from the data envelope', async () => {
    vi.stubGlobal('fetch', vi.fn(() => ok({ accounts: [{ id: 'x' }] })));
    const signal = new AbortController().signal;
    await expect(listProviderAccounts(signal)).resolves.toEqual({ accounts: [{ id: 'x' }] });
  });

  it.each([[1, true, {balance:0,unit:'credits'}], [2, true, null], [1, false, null]] as const)(
    'projects the stored balance for generation %s, supported %s', async (generation, supported, fields) => {
      vi.stubGlobal('fetch',vi.fn(()=>ok({account:receipt,usage_snapshot:{
        generation, supported, started_at_ms:10, checked_at_ms:20, balance:0, unit:'credits',
        usage:{balance:999},
      }})));
      const reading=await getAccountDetailReadings(new AbortController().signal,receipt);
      expect(reading.usageFields).toEqual(fields);
    },
  );

  it('only joins safe window readings to a supported, matching account receipt even without a scalar balance',async()=>{
    const snapshot={generation:1,started_at_ms:10,checked_at_ms:20,supported:true,balance:null,unit:null};
    const windows=[{window:'weekly',remainingPercent:0,groupIndex:2,private:'fixture-secret'}];
    const read=async (account:typeof receipt, usage_snapshot:typeof snapshot)=>{
      vi.stubGlobal('fetch',vi.fn(()=>ok({account,usage_snapshot,window_readings:windows})));
      return (await getAccountDetailReadings(new AbortController().signal,receipt)).usageFields;
    };
    expect(await read(receipt,snapshot)).toEqual({windows:[{window:'weekly',groupIndex:2,remainingPercent:0}]});
    expect(await read(receipt,{...snapshot,generation:2})).toBeNull();
    expect(await read(receipt,{...snapshot,supported:false})).toBeNull();
    expect(await read({...receipt,tenant_id:'other'},snapshot)).toBeNull();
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

  it('deleteProviderAccount sends DELETE with expected_revision and rejects invalid receipt', async () => {
    const fetchMock = vi.fn(() => ok({ removed: true, account: receipt }));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;
    await deleteProviderAccount(signal, receipt);
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, { method: string; body: string }];
    expect(path.endsWith(`/api/plugins/provider-accounts/${receipt.id}`)).toBe(true);
    expect(init.method).toBe('DELETE');
    expect(JSON.parse(init.body)).toEqual({ expected_revision: receipt.revision });
    vi.stubGlobal('fetch', vi.fn(() => ok({ removed: false })));
    await expect(deleteProviderAccount(signal, receipt)).rejects.toThrow('Invalid account delete receipt');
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

  it.each([
    [], [{ id: 'foreign', ok: false, error: 'conflict' }],
    [{ id: receipt.id, ok: 'true' }], [{ id: receipt.id, ok: true, account: { ...receipt, id: 'foreign' } }],
    [{ id: receipt.id, ok: true, account: receipt }, { id: receipt.id, ok: false, error: 'conflict' }],
  ].map(results => ({ results })))('rejects missing, foreign, duplicate or malformed batch receipts', async ({ results }) => {
    vi.stubGlobal('fetch', vi.fn(() => ok({ results })));
    await expect(batchAccounts(new AbortController().signal, 'disable', [{ id: receipt.id, expectedRevision: 3 }]))
      .rejects.toThrow('Invalid batch receipt');
  });

  it('batchAccounts maps per-item outcomes without throwing on partial failure', async () => {
    vi.stubGlobal('fetch', vi.fn(() => ok({
      results: [
        { id: receipt.id, ok: true, account: receipt },
        { id: '00000000-0000-4000-8000-000000000002', ok: false, error: 'conflict' },
      ],
    })));
    const signal = new AbortController().signal;
    const outcomes = await batchAccounts(signal, 'disable', [
      { id: receipt.id, expectedRevision: 3 }, { id: '00000000-0000-4000-8000-000000000002', expectedRevision: 2 },
    ]);
    expect(outcomes).toHaveLength(2);
    expect(outcomes[0]).toMatchObject({ ok: true });
    expect(outcomes[1]).toEqual({ id: '00000000-0000-4000-8000-000000000002', ok: false, error: 'conflict' });
  });
});


describe('installed-plugin create contract', () => {
  const lock = receipt.source_lock;
  const preEnrollment: PreEnrollment = {
    id: '00000000-0000-4000-8000-000000000010', instance_id: '00000000-0000-4000-8000-000000000011',
    revision: 1, status: 'pre_enrolled', source_lock: lock, runtime_authorized: false,
  };

  it('createProviderAccount posts provider + source_lock and never channel_id', async () => {
    const receiptNoChannel = { ...receipt, channel_id: undefined, dispatch: { ...receipt.dispatch, channel_id: undefined } };
    const fetchMock = vi.fn(() => ok({ account: receiptNoChannel }));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;
    await createProviderAccount(signal, { provider: 'codearts', lock, preEnrollment, tenant: ' default ' });
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, { body: string }];
    expect(path).toBe('/api/plugins/provider-accounts');
    const body = JSON.parse(init.body);
    expect(body).toEqual({
      provider: 'codearts', source_lock: lock,
      pre_enroll_account_id: preEnrollment.id, expected_pre_enroll_revision: 1, tenant_id: 'default',
    });
    expect(body.channel_id).toBeUndefined();
  });

  it('createProviderAccount omits pre-enrollment keys when none is chosen', async () => {
    const fetchMock = vi.fn(() => ok({ account: receipt }));
    vi.stubGlobal('fetch', fetchMock);
    await createProviderAccount(new AbortController().signal, { provider: 'codearts', lock, tenant: '' });
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    expect(body).toEqual({ provider: 'codearts', source_lock: lock });
  });

  it('listCreateProviders reads backend create-options first', async () => {
    vi.stubGlobal('fetch', vi.fn(() => ok({ providers: [{ provider: 'codearts', label: 'CodeArts', version: '1.0.0', family: 'agent', source_locks: [lock], pre_enrollments: [preEnrollment] }] })));
    const providers = await listCreateProviders(new AbortController().signal);
    expect(providers).toEqual([{
      provider: 'codearts', label: 'CodeArts', version: '1.0.0', family: 'agent', runtimeAuthorized: false,
      sourceLocks: [lock], preEnrollments: [preEnrollment],
    }]);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it('listCreateProviders falls back to installed provider plugins on 404', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url.endsWith('/create-options')) return Promise.resolve(new Response(JSON.stringify({ error: 'not found' }), { status: 404 }));
      return ok({ accounts: [preEnrollment] });
    }));
    pluginPreviewMocks.listPluginSourceLocks.mockResolvedValue([lock]);
    pluginCenterMocks.listPluginSources.mockResolvedValue([{
      id: 'fixture-source', url: 'https://example.test', revision: 1, trusted_keys: [],
      snapshot: {
        revision: 1, source_revision: 1, catalog_sha256: sha, fetched_at_utc_ms: 1, schema_version: 1,
        omitted_entries: 0,
        entries: [
          { id: 'agent2api-wasm-codearts', name: 'CodeArts', category: 'agent', enabled: true, releases: [{ version: '0.1.0-beta.2', enabled: true, prerelease: false, target: 'wasm32-unknown-unknown', asset_url: 'https://example.test/a.zip', size: 1, sha256: sha, signature: { state: 'absent' } }], omitted_releases: 0 },
          { id: 'not-installed', name: 'Not Installed', category: 'agent', enabled: true, releases: [], omitted_releases: 0 },
          { id: 'collector', name: 'Collector', category: 'local_collector', enabled: true, releases: [], omitted_releases: 0 },
        ],
      },
    }]);
    const record = (version: string, category: string, installed = true) => ({
      version, category, installed, source_id: 'fixture-source', source_revision: 1,
      snapshot_revision: 1, catalog_sha256: sha, archive_sha256: sha, archive_bytes: 1,
    });
    // Directory rows and installation records are different evidence. A same-ID
    // mirror, an orphan collector, and an approval-only plugin must not become choices.
    const sources = await pluginCenterMocks.listPluginSources();
    const mirror = { ...sources[0], id: 'other-source', snapshot: { ...sources[0].snapshot,
      entries: [{ ...sources[0].snapshot.entries[0], name: 'Wrong source' }] } };
    pluginCenterMocks.listPluginSources.mockResolvedValue([mirror, ...sources]);
    pluginCenterMocks.listPluginInstalls.mockResolvedValue([
      { plugin_id: 'agent2api-wasm-codearts', revision: 1, state: 'enabled', active_version: '0.1.0-beta.2', runtime_authorized: true,
        versions: { '0.1.0-beta.2': record('0.1.0-beta.2', 'agent') } },
      { plugin_id: 'collector', revision: 1, state: 'enabled', active_version: '1.0.0', runtime_authorized: true,
        versions: { '1.0.0': record('1.0.0', 'local_collector') } },
      { plugin_id: 'orphan-collector', revision: 1, state: 'enabled', active_version: '1.0.0', runtime_authorized: true,
        versions: { '1.0.0': record('1.0.0', 'local_collector') } },
      { plugin_id: 'approved-provider', revision: 1, state: 'approved', active_version: null,
        versions: { '1.0.0': record('1.0.0', 'agent', false) } },
      { plugin_id: 'approved-collector', revision: 1, state: 'approved', active_version: null,
        versions: { '1.0.0': record('1.0.0', 'local_collector', false), '2.0.0': record('2.0.0', 'local_collector', false) } },
    ]);
    const providers = await listCreateProviders(new AbortController().signal);
    expect(providers).toHaveLength(1);
    expect(providers[0]).toMatchObject({
      provider: 'agent2api-wasm-codearts', label: 'CodeArts', version: '0.1.0-beta.2', family: 'agent',
      runtimeAuthorized: true, sourceLocks: [lock], preEnrollments: [preEnrollment],
    });
  });
});

describe('deleteProviderAccount', () => {
  it('DELETEs the account path with expected_revision and returns the deleted account view', async () => {
    const fetchMock = vi.fn(() => ok({ account: receipt }));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;
    const deleted = await deleteProviderAccount(signal, { id: receipt.id, revision: receipt.revision });
    expect(deleted).toEqual(receipt);
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, { method: string; body: string; signal: AbortSignal }];
    expect(path).toBe(`/api/plugins/provider-accounts/${receipt.id}`);
    expect(init.method).toBe('DELETE');
    expect(JSON.parse(init.body)).toEqual({ expected_revision: receipt.revision });
    expect(init.signal).toBe(signal);
  });

  it('rejects a receipt for a different account instead of claiming it was deleted', async () => {
    vi.stubGlobal('fetch', vi.fn(() => ok({ account: { ...receipt, id: 'other' } })));
    const signal = new AbortController().signal;
    await expect(deleteProviderAccount(signal, { id: receipt.id, revision: 3 })).rejects.toThrow('Invalid account delete receipt');
  });

  it('surfaces 409 and 404 through failureStatus so the caller can report conflict vs missing', async () => {
    for (const status of [409, 404]) {
      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ success: false }), { status }))));
      const error = await deleteProviderAccount(new AbortController().signal, { id: receipt.id, revision: 3 }).catch(value => value);
      expect(failureStatus(error)).toBe(status);
    }
  });
});

describe('connections / snapshot / groups api', () => {
  it('listAccountConnections reads only positive readings and rejects malformed rows', async () => {
    const second = '00000000-0000-4000-8000-000000000002';
    const fetchMock = vi.fn(() => ok({ connections: [{ account_id: receipt.id, active: 2 }, { account_id: second, active: 1 }] }));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;
    const rows = await listAccountConnections(signal);
    expect(rows).toEqual([{ account_id: receipt.id, active: 2 }, { account_id: second, active: 1 }]);
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, { method: string; signal: AbortSignal }];
    expect(path).toBe('/api/plugins/provider-accounts/connections');
    expect(init.method).toBe('GET');
    expect(init.signal).toBe(signal);
    // 坏形状一律拒绝：绝不把没读到的值猜成 0
    vi.stubGlobal('fetch', vi.fn(() => ok({ connections: [{ account_id: 'not-a-uuid', active: 3 }] })));
    await expect(listAccountConnections(new AbortController().signal)).rejects.toThrow('Invalid connections response');
  });

  it('getUsageSnapshot passes account_id as a query param and exposes at/fields', async () => {
    const snapshot = { at: 1_700_000_000_000, results: [{ account_id: receipt.id, provider: 'CodeArts', supported: true, fields: { balance: 7, unit: 'CNY' } }] };
    const fetchMock = vi.fn(() => ok(snapshot));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;
    const value = await getUsageSnapshot(signal, receipt.id);
    expect(value).toEqual({
      at: 1_700_000_000_000,
      results: [{ account_id: receipt.id, provider: 'CodeArts', supported: true, reason: undefined, fields: { balance: 7, unit: 'CNY' } }],
    });
    const allCalls = fetchMock.mock.calls as unknown as [string, { method: string; body?: string; signal: AbortSignal }][];
    expect(allCalls[0][0]).toBe(`/api/plugins/provider-accounts/usage/snapshot?account_id=${receipt.id}`);
    await getUsageSnapshot(new AbortController().signal);
    expect(allCalls[1][0]).toBe('/api/plugins/provider-accounts/usage/snapshot');
    expect(allCalls[0][1].signal).toBe(signal);
  });

  it('getUsageSnapshot reports a missing round as at:null instead of inventing a time', async () => {
    vi.stubGlobal('fetch', vi.fn(() => ok({ at: null, results: [] })));
    await expect(getUsageSnapshot(new AbortController().signal)).resolves.toEqual({ at: null, results: [] });
    // 坏形状（at 是字符串）拒绝，不让界面显示假时间
    vi.stubGlobal('fetch', vi.fn(() => ok({ at: 'recently', results: [] })));
    await expect(getUsageSnapshot(new AbortController().signal)).rejects.toThrow('Invalid usage snapshot response');
  });

  it('listAccountGroups reads the group envelope and rejects duplicated or malformed rows', async () => {
    vi.stubGlobal('fetch', vi.fn(() => ok({ groups: [{ name: '主力', order: 0, account_count: 2, revision: 5 }, { name: '备用', order: 1, account_count: 0 }] })));
    await expect(listAccountGroups(new AbortController().signal)).resolves.toEqual([
      { name: '主力', order: 0, account_count: 2, revision: 5 },
      { name: '备用', order: 1, account_count: 0 },
    ]);
    vi.stubGlobal('fetch', vi.fn(() => ok({ groups: [{ name: 'x', order: 0, account_count: 0 }, { name: 'x', order: 1, account_count: 0 }] })));
    await expect(listAccountGroups(new AbortController().signal)).rejects.toThrow('Invalid account groups response');
  });

  it('round-trips opaque group revisions without number conversion, including an empty group', async () => {
    const revision = 'a5'.repeat(32);
    const f = vi.fn(() => ok({ groups: [{ name: 'empty', order: 0, account_count: 0, revision }] }));
    vi.stubGlobal('fetch', f);
    const signal = new AbortController().signal;
    const [row] = await listAccountGroups(signal);
    expect(row.revision).toBe(revision);
    await updateAccountGroup(signal, row.name, { name: 'next', expected_revision: row.revision });
    const calls = f.mock.calls as unknown as [string, { body: string }][];
    expect(JSON.parse(calls[1][1].body)).toEqual({ name: 'next', expected_revision: revision });
    await expect(updateAccountGroup(signal, row.name, { name: 'next', expected_revision: 'bad' }))
      .rejects.toThrow('Invalid group revision');
  });

  it('createAccountGroup trims the name and posts it as the body', async () => {
    const fetchMock = vi.fn(() => ok({ groups: [{ name: '临时', order: 0, account_count: 0 }] }));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;
    await createAccountGroup(signal, ' 临时 ');
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, { method: string; body: string; signal: AbortSignal }];
    expect(path).toBe('/api/plugins/provider-accounts/groups');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ name: '临时' });
    expect(init.signal).toBe(signal);
    await expect(createAccountGroup(new AbortController().signal, '   ')).rejects.toThrow('Invalid group name');
  });

  it('updateAccountGroup PATCHes the encoded group path with only the requested fields', async () => {
    const fetchMock = vi.fn(() => ok({ groups: [{ name: '核心', order: 0, account_count: 1 }] }));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;
    await updateAccountGroup(signal, '主力 组', { name: '核心', expected_revision: 3 });
    const calls = fetchMock.mock.calls as unknown as [string, { method: string; body: string }][];
    expect(calls[0][0]).toBe('/api/plugins/provider-accounts/groups/%E4%B8%BB%E5%8A%9B%20%E7%BB%84');
    expect(JSON.parse(calls[0][1].body)).toEqual({ name: '核心', expected_revision: 3 });
    await updateAccountGroup(signal, '备用', { order: 2 });
    expect(JSON.parse(calls[1][1].body)).toEqual({ order: 2 });
    await expect(updateAccountGroup(signal, '备用', {})).rejects.toThrow('Empty group update');
    await expect(updateAccountGroup(signal, '备用', { order: -1 })).rejects.toThrow('Invalid group order');
  });

  it('deleteAccountGroup sends a DELETE to the encoded group path and returns the remaining groups', async () => {
    const fetchMock = vi.fn(() => ok({ groups: [{ name: '备用', order: 0, account_count: 1 }] }));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;
    const rows = await deleteAccountGroup(signal, '主力 组');
    expect(rows).toEqual([{ name: '备用', order: 0, account_count: 1 }]);
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, { method: string; signal: AbortSignal }];
    expect(path).toBe('/api/plugins/provider-accounts/groups/%E4%B8%BB%E5%8A%9B%20%E7%BB%84');
    expect(init.method).toBe('DELETE');
    expect(init.signal).toBe(signal);
  });
});
