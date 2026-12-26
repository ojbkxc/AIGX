import { describe, expect, it } from 'vitest';
import type {
  AccountCatalogAccount,
  AccountCatalogAlias,
  AccountCatalogModelRow,
  AccountCatalogProjection,
} from '../../api/pluginAccountCatalog';
import {
  aliasKeyOf,
  buildReviewIndex,
  filterReviewRows,
  hasActiveReviewFilter,
  parseReviewUrl,
  resolveReviewFocus,
  reviewFilterOptions,
  rowAliases,
  rowCustomerState,
  rowHasAlias,
  rowLineCounts,
  rowLines,
  summarizeReview,
} from './accountModelReview';

const A1 = '00000000-0000-4000-8000-000000000001';
const A2 = '00000000-0000-4000-8000-000000000002';
const LOCK = {
  id: 'demo', version: '1.0.0', target: 'wasm32-unknown-unknown',
  catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 100,
};

function modelRow(accountId: string, modelId: string, over: Partial<AccountCatalogModelRow> = {}): AccountCatalogModelRow {
  const source = {
    kind: 'plugin_account' as const, account_id: accountId, provider: 'demo',
    plugin_version: '1.0.0', target: 'wasm32-unknown-unknown', source_id: 'demo', source_label: 'Demo 账号',
  };
  return {
    model_key: `${accountId}:${modelId}`,
    account_id: accountId,
    provider: 'demo',
    model_id: modelId,
    catalog_revision: 1,
    origin: 'manual_staging',
    audited: false,
    aliases: [],
    published: false,
    published_aliases: [],
    route_available: false,
    reason_code: 'model_not_approved',
    publication_blockers: ['model_not_approved'],
    source,
    ...over,
  };
}

function account(accountId: string, over: Partial<AccountCatalogAccount> = {}): AccountCatalogAccount {
  return {
    account_id: accountId,
    instance_id: '00000000-0000-4000-8000-0000000000aa',
    provider: 'demo',
    provider_label: 'Demo',
    plugin_version: '1.0.0',
    target: 'wasm32-unknown-unknown',
    source_lock: LOCK,
    account_revision: 1,
    account_status: 'pre_enrolled',
    catalog_revision: 1,
    catalog_state: 'draft',
    origin: 'manual_staging',
    sync_state: 'manual',
    staged_models: [],
    audited_model_ids: [],
    approved_aliases: [],
    published: false,
    published_models: [],
    publication_blockers: ['model_not_approved'],
    route_available: false,
    models: [],
    source: {
      kind: 'plugin_account', account_id: accountId, provider: 'demo',
      plugin_version: '1.0.0', target: 'wasm32-unknown-unknown', source_id: 'demo', source_label: 'Demo 账号',
    },
    ...over,
  };
}

function alias(publicModel: string, sources: AccountCatalogAlias['sources'], over: Partial<AccountCatalogAlias> = {}): AccountCatalogAlias {
  return {
    alias_key: aliasKeyOf(publicModel),
    public_model: publicModel,
    route_available: sources.some((s) => s.route_available),
    conflict: new Set(sources.map((s) => s.account_id)).size > 1,
    sources,
    ...over,
  };
}

function projection(): AccountCatalogProjection {
  return {
    route_version: 7,
    runner_ready: true,
    accounts: [
      account(A1, {
        account_label: '账号一',
        models: [
          modelRow(A1, 'up/Shared', {
            aliases: ['Shared-Alias'], published_aliases: ['Shared-Alias'], audited: true, published: true,
            route_available: true, reason_code: 'eligible', publication_blockers: [],
          }),
        ],
      }),
      account(A2, {
        account_label: '账号二',
        account_revision: 2,
        models: [
          modelRow(A2, 'up/Shared', {
            aliases: ['Shared-Alias'], published_aliases: ['Shared-Alias'], audited: true, published: true,
            route_available: false, reason_code: 'runner_unavailable', publication_blockers: ['runner_unavailable'],
          }),
          modelRow(A2, 'up/Only2', {
            aliases: ['Only-Two'], published_aliases: [], audited: true, published: false,
            route_available: false, reason_code: 'publication_blocked', publication_blockers: ['catalog_stale'],
            origin: 'plugin_sync',
          }),
        ],
      }),
    ],
    aliases: [
      alias('Shared-Alias', [
        { account_id: A1, provider: 'demo', model_id: 'up/Shared', alias: 'Shared-Alias', audited: true, published: true, route_available: true, reason_code: 'eligible', customer_available: true, customer_reason_code: 'eligible' },
        { account_id: A2, provider: 'demo', model_id: 'up/Shared', alias: 'Shared-Alias', audited: true, published: true, route_available: false, reason_code: 'runner_unavailable', customer_available: false, customer_reason_code: 'route_unavailable' },
      ]),
      alias('Only-Two', [
        { account_id: A2, provider: 'demo', model_id: 'up/Only2', alias: 'Only-Two', audited: true, published: false, route_available: false, reason_code: 'publication_blocked' },
      ]),
    ],
  };
}

describe('account model review index', () => {
  it('keeps two accounts with the same upstream model id as two independent rows', () => {
    const index = buildReviewIndex(projection());
    expect(index.rows.map((row) => row.key)).toEqual([
      `${A1}:up/Shared`, `${A2}:up/Shared`, `${A2}:up/Only2`,
    ]);
    const [r1, r2] = index.rows;
    expect(r1.accountId).toBe(A1);
    expect(r2.accountId).toBe(A2);
    expect(r1.modelId).toBe(r2.modelId);
    // 四状态互相独立：已审核 ≠ 已发布 ≠ 路由可用。
    expect(r1.audited).toBe(true);
    expect(r1.published).toBe(true);
    expect(r1.routeAvailable).toBe(true);
    expect(r2.routeAvailable).toBe(false);
    const only2 = index.rows[2];
    expect(only2.audited).toBe(true);
    expect(only2.published).toBe(false);
    expect(only2.routeAvailable).toBe(false);
    expect(only2.origin).toBe('plugin_sync');
  });

  it('collects aliases per row, alias lines and counts without cross-account leakage', () => {
    const index = buildReviewIndex(projection());
    const [r1, r2] = index.rows;
    expect(rowAliases(r1)).toEqual(['Shared-Alias']);
    expect(rowLines(r1, index).map((line) => line.alias)).toEqual(['Shared-Alias']);
    // 同名别名跨两个来源，行内仍只展示自己的来源线路。
    expect(rowLines(r1, index)[0].sources).toHaveLength(2);
    expect(rowLines(r2, index)[0].conflict).toBe(true);
    expect(rowLineCounts(r1, index)).toEqual({ available: 1, total: 2 });
    expect(rowLineCounts(r2, index)).toEqual({ available: 1, total: 2 });
    expect(rowHasAlias(r1, 'Shared-Alias')).toBe(true);
    expect(rowHasAlias(r1, 'shared-alias')).toBe(false); // 精确、区分大小写
    expect(rowHasAlias(index.rows[2], 'Shared-Alias')).toBe(false);
  });

  it('computes customer availability per row only when the projection carries customer_* fields', () => {
    const index = buildReviewIndex(projection());
    const [r1, r2, only2] = index.rows;
    expect(rowCustomerState(r1, index)).toEqual({ available: true, reasonCode: 'eligible' });
    expect(rowCustomerState(r2, index)).toEqual({ available: false, reasonCode: 'route_unavailable' });
    expect(rowCustomerState(only2, index)).toBeNull();
  });

  it('does not borrow alias-wide availability when this source has no customer receipt', () => {
    const data = projection();
    const shared = data.aliases[0];
    shared.customer_available = true;
    shared.customer_reason_code = 'eligible';
    delete shared.sources[1].customer_available;
    delete shared.sources[1].customer_reason_code;
    const index = buildReviewIndex(data);
    expect(rowCustomerState(index.rows[1], index)).toBeNull();
  });

  it('offers source/provider/account filter options and filters by them plus case-insensitive alias', () => {
    const index = buildReviewIndex(projection());
    const options = reviewFilterOptions(index.rows);
    expect(options.sources.map((o) => o.value)).toEqual(['demo']);
    expect(options.providers.map((o) => o.value)).toEqual(['demo']);
    expect(options.accounts.map((o) => o.value).sort()).toEqual([A1, A2]);

    expect(filterReviewRows(index.rows, index, { source: 'demo', provider: '', account: '', alias: '' })).toHaveLength(3);
    expect(filterReviewRows(index.rows, index, { source: 'other', provider: '', account: '', alias: '' })).toHaveLength(0);
    expect(filterReviewRows(index.rows, index, { source: '', provider: 'demo', account: A1, alias: '' }).map((r) => r.key))
      .toEqual([`${A1}:up/Shared`]);
    expect(filterReviewRows(index.rows, index, { source: '', provider: '', account: A2, alias: '' })).toHaveLength(2);
    expect(filterReviewRows(index.rows, index, { source: '', provider: '', account: '', alias: 'only' }).map((r) => r.key))
      .toEqual([`${A2}:up/Only2`]);
    expect(filterReviewRows(index.rows, index, { source: '', provider: '', account: '', alias: 'shared' })).toHaveLength(2);
    expect(filterReviewRows(index.rows, index, { source: '', provider: '', account: '', alias: 'nope' })).toHaveLength(0);
  });

  it('summarizes visible rows', () => {
    const index = buildReviewIndex(projection());
    expect(summarizeReview(index.rows)).toEqual({ total: 3, audited: 3, published: 2, routeAvailable: 1 });
    expect(hasActiveReviewFilter({ source: '', provider: '', account: '', alias: '  ' })).toBe(false);
    expect(hasActiveReviewFilter({ source: 'demo', provider: '', account: '', alias: '' })).toBe(true);
  });
});

describe('review URL parsing and legacy focus resolution', () => {
  const idx = () => buildReviewIndex(projection());

  it('parses filters and single account/model parameters', () => {
    const state = parseReviewUrl(new URLSearchParams({
      source: 'demo', provider: 'demo', account: A1, model: 'Shared-Alias', alias: 'share', fromProvider: A2,
    }));
    expect(state.filters).toEqual({ source: 'demo', provider: 'demo', account: A1, alias: 'share' });
    expect(state.focus).toEqual({ account: A1, alias: 'Shared-Alias', invalid: false, fromProvider: A2 });
  });

  it('marks duplicated or malformed account/model parameters invalid instead of guessing', () => {
    for (const query of [
      `account=${A1}&account=${A2}`,
      `account=${A1}&model=x&model=y`,
      'account=not-a-uuid',
      `model=${'x'}`,
      `account=${A1}&model=`,
    ]) {
      const state = parseReviewUrl(new URLSearchParams(query));
      expect(state.focus.invalid).toBe(true);
      expect(resolveReviewFocus(idx(), state.focus)).toEqual({ kind: 'invalid' });
    }
    // An invalid registry identity must not fall back to catalog-only navigation.
    const ok = parseReviewUrl(new URLSearchParams(`account=${A1}&fromProvider=bad`));
    expect(ok.focus).toEqual({ account: A1, alias: null, invalid: true, fromProvider: null });
  });

  it('resolves account-only focus and reports missing or revoked accounts explicitly', () => {
    expect(resolveReviewFocus(idx(), { account: null, alias: null, invalid: false, fromProvider: null }))
      .toEqual({ kind: 'none' });
    expect(resolveReviewFocus(idx(), { account: A1, alias: null, invalid: false, fromProvider: null }))
      .toMatchObject({ kind: 'resolved', account: A1, alias: null, focusedRowKey: null });
    expect(resolveReviewFocus(idx(), { account: '00000000-0000-4000-8000-0000000000ff', alias: null, invalid: false, fromProvider: null }))
      .toMatchObject({ kind: 'account-missing' });
    const revoked = buildReviewIndex({
      route_version: 1, runner_ready: true,
      accounts: [account(A1, { account_status: 'revoked' })], aliases: [],
    });
    expect(resolveReviewFocus(revoked, { account: A1, alias: null, invalid: false, fromProvider: null }))
      .toMatchObject({ kind: 'account-revoked' });
  });

  it('resolves alias within the given account only; unpublished or missing aliases are explained', () => {
    expect(resolveReviewFocus(idx(), { account: A1, alias: 'Shared-Alias', invalid: false, fromProvider: null }))
      .toMatchObject({ kind: 'resolved', account: A1, alias: 'Shared-Alias', focusedRowKey: `${A1}:up/Shared` });
    expect(resolveReviewFocus(idx(), { account: A2, alias: 'Only-Two', invalid: false, fromProvider: null }))
      .toMatchObject({ kind: 'alias-unpublished', account: A2, alias: 'Only-Two' });
    expect(resolveReviewFocus(idx(), { account: A1, alias: 'Only-Two', invalid: false, fromProvider: null }))
      .toMatchObject({ kind: 'alias-missing', account: A1, alias: 'Only-Two' });
    expect(resolveReviewFocus(idx(), { account: A1, alias: 'shared-alias', invalid: false, fromProvider: null }))
      .toMatchObject({ kind: 'alias-missing' }); // 大小写不兜底
  });

  it('does not take the spelling of a case-sensitive link from another account’s aggregate alias', () => {
    const data = projection();
    Object.assign(data.accounts[1].models[0], { aliases:['SHARED-ALIAS'], published_aliases:['SHARED-ALIAS'] });
    data.aliases[0].sources[1].alias = 'SHARED-ALIAS';
    const index = buildReviewIndex(data);
    expect(resolveReviewFocus(index, { account:A2, alias:'Shared-Alias', invalid:false, fromProvider:null }).kind).toBe('alias-missing');
    expect(resolveReviewFocus(index, { account:A2, alias:'SHARED-ALIAS', invalid:false, fromProvider:null }).kind).toBe('resolved');
  });

  it('resolves only rows whose published snapshot contains the exact target alias', () => {
    const data = projection();
    data.accounts[1].models.push(modelRow(A2, 'up/Other', {
      aliases: ['Shared-Alias'], published_aliases: ['Other-Live'], published: true,
    }));
    const res = resolveReviewFocus(buildReviewIndex(data), { account:A2, alias:'Shared-Alias', invalid:false, fromProvider:null });
    expect(res.kind).toBe('resolved');
    if (res.kind === 'resolved') {
      expect(res.rows.map(r => r.key)).toEqual([`${A2}:up/Shared`]);
      expect(res.focusedRowKey).toBe(`${A2}:up/Shared`);
    }
  });

  it('does not silently pick the first row when one alias maps to multiple rows', () => {
    const multi = buildReviewIndex({
      route_version: 1, runner_ready: true,
      accounts: [
        account(A1, {
          models: [
            modelRow(A1, 'm1', { aliases: ['pub'], published_aliases: ['pub'], published: true, route_available: true, reason_code: 'eligible' }),
            modelRow(A1, 'm2', { aliases: ['pub'], published_aliases: ['pub'], published: true, route_available: true, reason_code: 'eligible' }),
          ],
        }),
      ],
      aliases: [],
    });
    const res = resolveReviewFocus(multi, { account: A1, alias: 'pub', invalid: false, fromProvider: null });
    expect(res.kind).toBe('resolved');
    if (res.kind === 'resolved') {
      expect(res.rows.map((r) => r.key)).toEqual([`${A1}:m1`, `${A1}:m2`]);
      expect(res.focusedRowKey).toBeNull();
    }
  });

  it('reports alias-missing when the account exists but has no models yet', () => {
    const empty = buildReviewIndex({
      route_version: 1, runner_ready: true, accounts: [account(A1)], aliases: [],
    });
    expect(resolveReviewFocus(empty, { account: A1, alias: null, invalid: false, fromProvider: null }))
      .toMatchObject({ kind: 'resolved', rows: [], focusedRowKey: null });
    expect(resolveReviewFocus(empty, { account: A1, alias: 'x', invalid: false, fromProvider: null }))
      .toMatchObject({ kind: 'alias-missing' });
  });
});

describe('registry identity in the model review projection', () => {
  it('joins a sealed profile to the exact registry account, never to its plugin or pre-enrollment UUID', async () => {
    const { readAccountCatalogProjection } = await import('../../api/pluginAccountCatalog');
    const registryId = '00000000-0000-4000-8000-000000000003';
    const catalog = account(A1, {provider_account_id:registryId, provider_account_status:'active', tenant_id:'tenant',
      models:[modelRow(A1, 'shared')]});
    const row = {provider_account_id:registryId, tenant_id:'tenant', provider:'qoder', plugin_id:'demo',
      revision:1, generation:2, label:null, status:'active', binding_state:'linked', catalog_account_id:A1};
    const profile = {account_id:registryId, tenant_id:'tenant', provider:'qoder', revision:1, generation:2,
      email:'q@example.test', name:'Q', nickname:'Nick'};
    const read = (profiles: unknown[], label: string|null = null) => buildReviewIndex(readAccountCatalogProjection({
      runner_ready:true, route_version:0, accounts:[catalog], aliases:[], registry_accounts:[{...row,label,
        display_profile:{email:'injected@example.test'}}], registry_profiles:profiles,
    })).rows[0];
    expect(read([profile])).toMatchObject({accountLabel:'q@example.test', accountId:A1, providerAccountId:registryId});
    expect(read([profile], '备注').accountLabel).toBe('备注');
    for (const invalid of [[], [profile,profile], [{...profile, account_id:A1}], [{...profile, revision:2}],
      [{...profile,tenant_id:'other'}], [{...profile,generation:1}], [{...profile,provider:'other'}]]) {
      expect(read(invalid).accountLabel).toBe(registryId);
    }
  });
});
