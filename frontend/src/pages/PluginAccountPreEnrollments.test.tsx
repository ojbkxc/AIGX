import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PluginAccountPreEnrollments, {
  CATALOG_LIMITS,
  parseAliasLines,
  readPublicationBlockers,
  routeReasonText,
  validIds,
} from './PluginAccountPreEnrollments';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (value: string) => value }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('plugin catalog publication blockers', () => {
  it('renders the recognized reasons once without echoing arbitrary data', () => {
    expect(readPublicationBlockers([
      'catalog_stale', 'toString', '<unknown>', 'catalog_stale',
      'alias_binding_missing', 'account_binding_missing', 'model_not_approved',
      'review_revoked', 'not_staged', 'runner_unavailable', 'validation_missing',
      'shared_authority_unavailable', null,
    ])).toEqual([
      'catalog_stale', 'alias_binding_missing', 'account_binding_missing',
      'model_not_approved', 'review_revoked', 'not_staged', 'runner_unavailable',
      'validation_missing', 'shared_authority_unavailable',
    ]);
  });

  it('accepts older responses with no reasons without implying readiness', () => {
    expect(readPublicationBlockers(undefined)).toEqual([]);
    expect(readPublicationBlockers('runner_unavailable')).toEqual([]);
    expect(routeReasonText('channel_account_disabled')).toBe('路由渠道中的账号已停用');
    expect(routeReasonText('validation_missing')).toBe('缺少原包运行验收');
    expect(routeReasonText('unknown')).toBe('不可用');
  });

  it('matches the raised account catalog bounds and alias limits', () => {
    expect(CATALOG_LIMITS).toEqual({ models: 1024, modelIdBytes: 512, totalBytes: 256 * 1024, aliases: 1024, revision: 4096 });
    expect(validIds(Array.from({ length: 1024 }, (_, index) => `m${index}`))).toBe(true);
    expect(validIds(Array.from({ length: 1025 }, (_, index) => `m${index}`))).toBe(false);
    expect(validIds(['a'.repeat(512)])).toBe(true);
    expect(validIds(['a'.repeat(513)])).toBe(false);
    const full = Array.from({ length: 512 }, (_, index) => `${String(index).padStart(4, '0')}${'b'.repeat(508)}`);
    expect(full.every(id => id.length === 512)).toBe(true);
    expect(validIds(full)).toBe(true);
    expect(validIds([...full, 'extra'])).toBe(false);
    expect(parseAliasLines(Array.from({ length: 1024 }, (_, index) => `alias${index} => m1`).join('\n')).valid).toBe(true);
    expect(parseAliasLines(Array.from({ length: 1025 }, (_, index) => `alias${index} => m1`).join('\n')).valid).toBe(false);
    const longAlias = 'a'.repeat(508);
    expect(parseAliasLines(Array.from({ length: 512 }, (_, index) =>
      `${String(index).padStart(4, '0')}${longAlias} => m1`).join('\n')).valid).toBe(true);
    expect(parseAliasLines(Array.from({ length: 513 }, (_, index) =>
      `${String(index).padStart(4, '0')}${longAlias} => m1`).join('\n')).valid).toBe(false);
  });
});

describe('plugin route network', () => {
  it('keeps the saved read-only view and links channel editing to the canonical workspace', async () => {
    const accountId = '00000000-0000-4000-8000-000000000001';
    const network = (routeVersion: number, revision: number, available: boolean) => ({
      route_version: routeVersion, runner_ready: true,
      channels: [{
        channel_id: 'route-e2e', name: 'Route E2E', mode: 'ordinary', revision,
        accounts: [{
          account_id: accountId, role: 'primary', priority: 10, weight: 2, available,
          account_status: 'pre_enrolled', reason: available ? null : 'channel_account_disabled',
        }],
      }],
      models: [{
        public_model: 'plugin-route-public',
        candidates: [{
          public_model: 'plugin-route-public', model_id: 'fixture-model', account_id: accountId,
          plugin_id: 'fixture', plugin_version: '1.0.0', target: 'wasm32-unknown-unknown',
          catalog_revision: 3, route_version: routeVersion, channel_id: 'route-e2e',
          channel_name: 'Route E2E', mode: 'ordinary', role: 'primary', priority: 10,
          weight: 2, eligible: available, reason: available ? 'eligible' : 'channel_account_disabled',
        }],
      }],
    });
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const data = (value: unknown) => ({ success: true, data: value });
      if (url === '/api/plugins/accounts/pre-enrollments') {
        return { ok: true, status: 200, json: async () => data({ accounts: [] }) };
      }
      if (url === '/api/plugins/route-network') {
        return { ok: true, status: 200, json: async () => data({ network: network(4, 2, false) }) };
      }
      if (url === '/api/plugins/route-channels/route-e2e' && init?.method === 'PUT') {
        return { ok: true, status: 200, json: async () => data({ network: network(5, 3, true) }) };
      }
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginAccountPreEnrollments />);
    await screen.findByText('暂无账号预登记。');
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '路由网络' }));
    await screen.findByText('Route E2E');
    expect(screen.getAllByText(/路由渠道中的账号已停用/).length).toBeGreaterThan(0);
    expect(screen.getByText('路由快照版本').nextSibling?.textContent).toBe('4');
    expect(screen.getByRole('link', {name:'编辑该渠道'}).getAttribute('href')).toBe('/routing?tab=plugins&channel=route-e2e');
    expect(screen.getByRole('link', {name:'打开插件路由工作区'}).getAttribute('href')).toBe('/routing?tab=plugins');
    expect(screen.getByRole('link', {name:'plugin-route-public'}).getAttribute('href')).toBe('/routing?tab=plugins&model=plugin-route-public');
    expect(screen.queryByRole('button', {name:'保存路由渠道'})).toBeNull();
    expect(fetch.mock.calls.some(([,init]) => init?.method === 'PUT')).toBe(false);
  });
});

describe('plugin account lifecycle', () => {
  it('shows each account’s exact package and login state without exposing credential actions', async () => {
    const source = {
      id: 'agent2api-wasm-atomcode', version: '0.1.0-beta.2', target: 'wasm32-unknown-unknown',
      catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 1234,
    };
    const first = {
      id: '00000000-0000-4000-8000-000000000001', instance_id: '00000000-0000-4000-8000-000000000003',
      revision: 1, status: 'pre_enrolled', runtime_authorized: false, source_lock: source,
    };
    const second = {
      ...first, id: '00000000-0000-4000-8000-000000000002', revision: 2, status: 'revoked',
      source_lock: { ...source, archive_sha256: 'c'.repeat(64) },
    };
    const fetch = vi.fn(async () => ({
      ok: true, status: 200, json: async () => ({ success: true, data: { accounts: [first, second] } }),
    }));
    vi.stubGlobal('fetch', fetch);
    render(<PluginAccountPreEnrollments />);
    const row = (await screen.findByText(first.id)).closest('li')!;
    expect(row.querySelector('img')?.getAttribute('src')).toBe('/providers/atomcode.png');
    const revokedRow = screen.getByText(second.id).closest('li')!;
    expect(within(row).getByRole('link', { name: '查看关联的账号' }).getAttribute('href')).toBe('/channels?tab=provider-accounts&catalogAccount=' + first.id);
    fireEvent.click(within(row).getByText('账号详情'));
    fireEvent.click(within(revokedRow).getByText('账号详情'));
    expect(within(row).getByText(source.archive_sha256)).toBeTruthy();
    expect(within(row).getByText('仅预登记，未保存凭据，尚不能登录或刷新。')).toBeTruthy();
    expect(within(revokedRow).getByText(second.source_lock.archive_sha256)).toBeTruthy();
    expect(within(revokedRow).getByText('预登记已撤销，无法用于登录或刷新凭据。')).toBeTruthy();
    expect(within(row).getByRole('button', { name: '撤销预登记' })).toBeTruthy();
    expect(within(revokedRow).queryByRole('button')).toBeNull();
    expect(screen.queryByRole('button', { name: /登录|刷新凭据/ })).toBeNull();
    expect(fetch.mock.calls).toHaveLength(1);
    expect(fetch).toHaveBeenCalledWith('/api/plugins/accounts/pre-enrollments', expect.objectContaining({ method: 'GET' }));
  });

  it('synchronizes only the selected account revisions without publishing', async () => {
    const source = {
      id: 'agent2api-wasm-atomcode', version: '0.1.0-beta.2', target: 'wasm32-unknown-unknown',
      catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 1234,
    };
    const account = {
      id: '00000000-0000-4000-8000-000000000001', instance_id: '00000000-0000-4000-8000-000000000003',
      revision: 1, status: 'pre_enrolled', runtime_authorized: false, source_lock: source,
    };
    let catalog: Record<string, unknown> = {
      instance_id: account.instance_id, account_id: account.id, account_revision: 1,
      source_lock: source, catalog_revision: 1, model_ids: ['m1'], origin: 'manual_staging',
      state: 'draft', approved_model_ids: [], approved_aliases: [], sync_state: 'manual', sync_error: null,
      route_preflight: [{ model_id: 'm1', route_eligible: false, reason: 'model_not_approved' }],
      publication_blockers: ['model_not_approved'], published: false, customer_visible: false,
      route_eligible: false, route_version: 0, published_models: [],
    };
    const data = (value: unknown) => ({ success: true, data: value });
    const writes: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/sync')) {
        writes.push(JSON.parse(String(init?.body)));
        catalog = { ...catalog, catalog_revision: 2, origin: 'plugin_sync', model_ids: ['account-model'], sync_state: 'fresh' };
      }
      return { ok: true, status: 200, json: async () => data(url.endsWith('pre-enrollments') ? { accounts: [account] } : { catalog }) };
    }));
    render(<PluginAccountPreEnrollments />);
    fireEvent.click(await screen.findByRole('button', { name: '模型草稿' }));
    fireEvent.change(await screen.findByRole('combobox', { name: '同步方式' }), { target: { value: 'sync' } });
    const sync = await screen.findByRole('button', { name: '同步此账号的模型' });
    expect((sync as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /从此账号同步/ }));
    fireEvent.click(sync);
    await screen.findByText('已同步此账号的上游模型，请核对草稿。');
    expect(writes).toEqual([{ expected_account_revision: 1, expected_catalog_revision: 1 }]);
    expect((screen.getByRole('button', { name: '同步此账号的模型' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows the route preflight and requires explicit review before publishing', async () => {
    const source = {
      id: 'agent2api-wasm-atomcode', version: '0.1.0-beta.2', target: 'wasm32-unknown-unknown',
      catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 1234,
    };
    const account = {
      id: '00000000-0000-4000-8000-000000000001', instance_id: '00000000-0000-4000-8000-000000000003',
      revision: 1, status: 'pre_enrolled', runtime_authorized: false, source_lock: source,
    };
    let catalog: Record<string, unknown> = {
      instance_id: account.instance_id, account_id: account.id, account_revision: 1,
      source_lock: source, catalog_revision: 1, model_ids: ['m1'], origin: 'manual_staging',
      state: 'draft', approved_model_ids: [], approved_aliases: [], sync_state: 'manual', sync_error: null,
      route_preflight: [{ model_id: 'm1', route_eligible: false, reason: 'model_not_approved' }],
      publication_blockers: ['model_not_approved'], published: false, customer_visible: false,
      route_eligible: false, route_version: 0, published_models: [],
    };
    const data = (value: unknown) => ({ success: true, data: value });
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/plugins/accounts/pre-enrollments') {
        return { ok: true, status: 200, json: async () => data({ accounts: [account] }) };
      }
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      if (url === `/api/plugins/accounts/pre-enrollments/${account.id}/catalog` && init?.method === 'POST' && body?.action === 'approve') {
        catalog = {
          ...catalog,
          catalog_revision: 2, state: 'approved', approved_model_ids: body.model_ids,
          approved_aliases: body.aliases, publication_blockers: [],
          route_preflight: [{ model_id: 'm1', route_eligible: false, reason: 'publication_blocked' }],
        };
        return { ok: true, status: 200, json: async () => data({ catalog }) };
      }
      if (url === `/api/plugins/accounts/pre-enrollments/${account.id}/catalog` && init?.method === 'POST' && body?.action === 'publish') {
        catalog = {
          ...catalog,
          catalog_revision: 3, published: true, customer_visible: true, route_eligible: true,
          route_version: 1,
          route_preflight: [{ model_id: 'm1', route_eligible: true, reason: 'eligible' }],
          published_models: [{ public_model: 'm1', model_id: 'm1', account_id: account.id }],
        };
        return { ok: true, status: 200, json: async () => data({ catalog }) };
      }
      if (url === `/api/plugins/accounts/pre-enrollments/${account.id}/catalog`) {
        return { ok: true, status: 200, json: async () => data({ catalog }) };
      }
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginAccountPreEnrollments />);
    const row = (await screen.findByText(account.id)).closest('li')!;
    fireEvent.click(within(row).getByText('模型草稿'));
    const bind = await within(row).findByRole('checkbox', { name: /我已审核模型/ });
    expect(within(row).getByRole('list', { name: '逐模型路由预演' }).textContent).toContain('模型未审核通过');
    const publishButton = within(row).getByRole('button', { name: '发布模型' });
    expect((publishButton as HTMLButtonElement).disabled).toBe(true);
    const filter = within(row).getByRole('searchbox', { name: '筛选此账号的模型或公开别名' });
    const callsBeforeFilter = fetch.mock.calls.length;
    fireEvent.change(filter, {target: {value: 'missing-model'}});
    expect(within(row).getByText('没有匹配的模型。')).toBeTruthy();
    expect((within(row).getByRole('button', {name:'保存审核'}) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(row).getByRole('button', {name:'清除筛选'}));
    expect(fetch.mock.calls.length).toBe(callsBeforeFilter);
    fireEvent.click(bind);
    fireEvent.click(within(row).getByRole('button', { name: '保存审核' }));
    await vi.waitFor(() => expect(
      within(row).getByRole('list', { name: '逐模型路由预演' }).textContent,
    ).toContain('发布条件未就绪'));
    await vi.waitFor(() => expect((within(row).getByRole('button', { name: '发布模型' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(row).getByRole('button', { name: '发布模型' }));
    await vi.waitFor(() => expect(
      within(row).getByRole('list', { name: '逐模型路由预演' }).textContent,
    ).toContain('可参与路由'));
    expect((within(row).getByRole('button', { name: '下架模型' }) as HTMLButtonElement).disabled).toBe(false);
    const approveCall = fetch.mock.calls.find(([url, init]) =>
      url === `/api/plugins/accounts/pre-enrollments/${account.id}/catalog` && init?.method === 'POST' &&
      JSON.parse(String(init.body)).action === 'approve')!;
    const approveBody = JSON.parse(String(approveCall[1]?.body));
    expect(approveBody.account_id).toBe(account.id);
    expect(approveBody.model_ids).toEqual(['m1']);
    expect(approveBody.aliases).toEqual([{ alias: 'm1', model_id: 'm1' }]);
  });

  it('shows the fixed incomplete sync error instead of a bare stale state', async () => {
    const source = {
      id: 'agent2api-wasm-atomcode', version: '0.1.0-beta.2', target: 'wasm32-unknown-unknown',
      catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 1234,
    };
    const account = {
      id: '00000000-0000-4000-8000-000000000001', instance_id: '00000000-0000-4000-8000-000000000003',
      revision: 1, status: 'pre_enrolled', runtime_authorized: false, source_lock: source,
    };
    const catalog = {
      instance_id: account.instance_id, account_id: account.id, account_revision: 1,
      source_lock: source, catalog_revision: 1, model_ids: ['m1'], origin: 'plugin_sync',
      state: 'draft', approved_model_ids: [], approved_aliases: [], sync_state: 'stale', sync_error: 'incomplete',
      route_preflight: [{ model_id: 'm1', route_eligible: false, reason: 'model_not_approved' }],
      publication_blockers: ['model_not_approved', 'catalog_stale'], published: false, customer_visible: false,
      route_eligible: false, route_version: 0, published_models: [],
    };
    const data = (value: unknown) => ({ success: true, data: value });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true, status: 200,
      json: async () => data(url.endsWith('pre-enrollments') ? { accounts: [account] } : { catalog }),
    })));
    render(<PluginAccountPreEnrollments />);
    const row = (await screen.findByText(account.id)).closest('li')!;
    fireEvent.click(within(row).getByText('模型草稿'));
    await within(row).findByText('草稿审核状态');
    const status = within(row).getByText('模型同步状态').nextElementSibling?.textContent;
    expect(status).toContain('同步已过期');
    expect(status).toContain('上游模型目录读取未完成，已保留旧草稿并标记过期');
  });
});

describe('account model aliases and publication overview', () => {
  const source = {
    id: 'agent2api-wasm-atomcode', version: '0.1.0-beta.2', target: 'wasm32-unknown-unknown',
    catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 1234,
  };
  const account = {
    id: '00000000-0000-4000-8000-000000000001', instance_id: '00000000-0000-4000-8000-000000000003',
    revision: 1, status: 'pre_enrolled', runtime_authorized: false, source_lock: source,
  };
  const baseCatalog = (overrides: Record<string, unknown> = {}) => ({
    instance_id: account.instance_id, account_id: account.id, account_revision: 1,
    source_lock: source, catalog_revision: 3, model_ids: ['m1', 'm2'], origin: 'manual_staging',
    state: 'approved', approved_model_ids: ['m1'], approved_aliases: [{ alias: 'pub1', model_id: 'm1' }],
    sync_state: 'manual', sync_error: null,
    route_preflight: [
      { model_id: 'm1', route_eligible: true, reason: 'eligible' },
      { model_id: 'm2', route_eligible: false, reason: 'model_not_approved' },
    ],
    publication_blockers: [], published: true, customer_visible: true, route_eligible: true,
    route_version: 2,
    published_models: [{ public_model: 'pub1', model_id: 'm1', account_id: account.id }],
    ...overrides,
  });

  async function openEditor(catalog: Record<string, unknown>) {
    const data = (value: unknown) => ({ success: true, data: value });
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      url === '/api/plugins/accounts/pre-enrollments'
        ? { ok: true, status: 200, json: async () => data({ accounts: [account] }) }
        : { ok: true, status: 200, json: async () => data({ catalog }) }));
    render(<PluginAccountPreEnrollments />);
    const row = (await screen.findByText(account.id)).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '模型草稿' }));
    await within(row).findByRole('button', { name: '只读检查模型' });
    return row;
  }

  it.each(['matched', 'wrong-case', 'ambiguous', 'duplicate-query', 'stale-read'] as const)(
    'opens only the exact published alias in the requested account (%s)', async scenario => {
      const original = window.location.href;
      const alias = 'vendor/Shared+Beta';
      const other = { ...account, id: '00000000-0000-4000-8000-00000000000a' };
      const params = new URLSearchParams({
        tab: 'review', account: account.id, model: scenario === 'wrong-case' ? alias.toLowerCase() : alias,
      });
      if (scenario === 'duplicate-query') params.append('model', alias);
      window.history.replaceState({}, '', '/model-manage?' + params);
      const model = { public_model: alias, model_id: 'm1', account_id: account.id };
      const published = scenario === 'ambiguous' ? [model, { ...model, model_id: 'm2' }] : [model];
      const path = '/api/plugins/accounts/pre-enrollments';
      const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
        if (url === path) return { ok: true, status: 200, json: async () => ({ success: true, data: { accounts: [account, other] } }) };
        if (url !== `${path}/${account.id}/catalog`) throw new Error('Unexpected request: ' + url);
        if (scenario === 'stale-read') return { ok: false, status: 404, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ success: true,
          data: { catalog: baseCatalog({ published_models: published }) } }) };
      });
      vi.stubGlobal('fetch', fetch);
      try {
        render(<PluginAccountPreEnrollments />);
        await screen.findByText(account.id);
        expect(screen.queryByText(other.id)).toBeNull();
        if (scenario === 'matched') {
          const link = await screen.findByRole('link', { name: alias });
          const row = link.closest('tr')!;
          expect(within(row).getByText('m1')).toBeTruthy();
          expect(row.tabIndex).toBe(-1);
          await waitFor(() => expect(document.activeElement).toBe(row));
        } else if (scenario === 'stale-read') {
          expect(await screen.findByText('无法读取模型草稿。')).toBeTruthy();
        } else {
          await screen.findByText(scenario === 'duplicate-query'
            ? '无法定位链接指定的账号或模型。' : '此账号没有唯一匹配的已发布模型别名。');
          expect(document.activeElement?.tagName).not.toBe('TR');
        }
        expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
          [path, 'GET'], ...(scenario === 'duplicate-query' ? [] : [[`${path}/${account.id}/catalog`, 'GET']]),
        ]);
      } finally {
        window.history.replaceState({}, '', original);
      }
    },
  );

  it('groups public aliases by upstream model and flags selected models without one', async () => {
    const row = await openEditor(baseCatalog({ state: 'draft', approved_model_ids: [], approved_aliases: [],
      published: false, customer_visible: false, route_eligible: false, published_models: [],
      publication_blockers: ['model_not_approved'] }));
    expect(within(row).getByText(/已选 2 \/ 草稿 2 · 公开别名 2 条/)).toBeTruthy();
    expect(within(row).getAllByText('默认绑定')).toHaveLength(2);
    const aliases = within(row).getByLabelText('模型别名绑定（每行：公开别名 => 模型标识）') as HTMLTextAreaElement;
    fireEvent.change(aliases, { target: { value: 'pub1 => m1' } });
    expect(within(row).getByText(/已选 2 \/ 草稿 2 · 公开别名 1 条/)).toBeTruthy();
    expect(within(row).getByText('pub1')).toBeTruthy();
    expect(within(row).getByText('此模型无公开别名，保存后无法参与路由')).toBeTruthy();
    expect(within(row).queryByText('默认绑定')).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: '为无别名的已选模型生成默认别名' }));
    expect(aliases.value).toBe('pub1 => m1\nm2 => m2');
    expect(within(row).getByText(/已选 2 \/ 草稿 2 · 公开别名 2 条/)).toBeTruthy();
    expect(within(row).getByText('默认绑定')).toBeTruthy();
    expect(within(row).queryByText('此模型无公开别名，保存后无法参与路由')).toBeNull();
  });

  it('merges preflight and published models with public alias links and status', async () => {
    const row = await openEditor(baseCatalog());
    const table = within(row).getByRole('table', { name: '模型审核与发布总览' });
    expect(within(table).getByRole('columnheader', { name: '上游模型 id' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '审核别名 / 公开名' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '预演结论 / 原因' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '是否已发布' })).toBeTruthy();
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('m1');
    expect(within(rows[0]).getByRole('link', { name: 'pub1' }).getAttribute('href'))
      .toBe('/routing?tab=plugins&model=pub1&fromCatalog=' + account.id);
    expect(rows[0].textContent).toContain('可参与路由');
    expect(rows[0].textContent).toContain('已发布');
    expect(rows[1].textContent).toContain('m2');
    expect(rows[1].textContent).toContain('无');
    expect(rows[1].textContent).toContain('模型未审核通过');
    expect(rows[1].textContent).toContain('未发布');
    expect(screen.getByText(/这里管理账号预登记（不验证发布者签名、不保存凭据）、模型草稿审核发布与路由网络/)).toBeTruthy();
    expect(screen.queryByText('这里只保存账号预登记，不验证发布者签名，不保存凭据，也不会运行插件或接入路由。')).toBeNull();
  });
});
