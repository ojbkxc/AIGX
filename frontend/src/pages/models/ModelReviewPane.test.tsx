import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  listTokens: vi.fn(async () => ({ data: [{ id: 'key-1', name: '测试 Key', group: 'default' }] })),
  listGroups: vi.fn(async () => ({ data: [{ name: 'default' }] })),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (value: string, opts?: Record<string, unknown>) => opts
      ? value.replace(/\{\{(\w+)\}\}/g, (_, key: string) => String(opts[key] ?? ''))
      : value,
  }),
}));
vi.mock('../../api', () => ({ api: apiMocks }));

import ModelReviewPane from './ModelReviewPane';

const A1 = '00000000-0000-4000-8000-000000000001';
const A2 = '00000000-0000-4000-8000-000000000002';
const LOCK = {
  id: 'demo', version: '1.0.0', target: 'wasm32-unknown-unknown',
  catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 100,
};

function projection() {
  const source = (accountId: string) => ({
    kind: 'plugin_account', account_id: accountId, provider: 'demo',
    plugin_version: '1.0.0', target: 'wasm32-unknown-unknown', source_id: 'demo', source_label: 'Demo 账号',
  });
  const model = (accountId: string, modelId: string, over: Record<string, unknown>) => ({
    model_key: `${accountId}:${modelId}`, account_id: accountId, provider: 'demo', model_id: modelId,
    catalog_revision: 1, origin: 'manual_staging', audited: false, aliases: [], published: false,
    published_aliases: [], route_available: false, reason_code: 'model_not_approved',
    publication_blockers: ['model_not_approved'], source: source(accountId), ...over,
  });
  const account = (accountId: string, over: Record<string, unknown>) => ({
    account_id: accountId, instance_id: '00000000-0000-4000-8000-0000000000aa', provider: 'demo',
    provider_label: 'Demo', plugin_version: '1.0.0', target: 'wasm32-unknown-unknown', source_lock: LOCK,
    account_revision: 1, account_status: 'pre_enrolled', catalog_revision: 1, catalog_state: 'draft',
    origin: 'manual_staging', sync_state: 'manual', staged_models: [], audited_model_ids: [],
    approved_aliases: [], published: false, published_models: [], publication_blockers: [],
    route_available: false, models: [], source: source(accountId), ...over,
  });
  return {
    route_version: 7,
    runner_ready: true,
    accounts: [
      account(A1, {
        account_label: '账号一',
        provider_account_id: '00000000-0000-4000-8000-0000000000b1',
        provider_account_status: 'active',
        models: [
          model(A1, 'up/Shared', {
            aliases: ['Shared-Alias'], published_aliases: ['Shared-Alias'], audited: true, published: true,
            route_available: true, reason_code: 'eligible', publication_blockers: [],
          }),
        ],
      }),
      account(A2, {
        account_label: '账号二',
        account_revision: 2,
        sync_state: 'fresh',
        models: [
          model(A2, 'up/Shared', {
            aliases: ['Shared-Alias'], published_aliases: ['Shared-Alias'], audited: true, published: true,
            route_available: false, reason_code: 'runner_unavailable', publication_blockers: ['runner_unavailable'],
          }),
          model(A2, 'up/Only2', {
            aliases: ['Only-Two'], published_aliases: ['Only-Two'], audited: true, published: true,
            route_available: false, reason_code: 'publication_blocked', publication_blockers: ['catalog_stale'],
            origin: 'plugin_sync',
          }),
        ],
      }),
    ],
    aliases: [
      {
        alias_key: 'shared-alias', public_model: 'Shared-Alias', route_available: true, conflict: true,
        customer_available: true, customer_reason_code: 'eligible',
        sources: [
          { account_id: A1, provider: 'demo', model_id: 'up/Shared', alias: 'Shared-Alias', audited: true, published: true, route_available: true, reason_code: 'eligible', customer_available: true, customer_reason_code: 'eligible' },
          { account_id: A2, provider: 'demo', model_id: 'up/Shared', alias: 'Shared-Alias', audited: true, published: true, route_available: false, reason_code: 'runner_unavailable', customer_available: false, customer_reason_code: 'route_unavailable' },
        ],
      },
      {
        alias_key: 'only-two', public_model: 'Only-Two', route_available: false, conflict: false,
        sources: [
          { account_id: A2, provider: 'demo', model_id: 'up/Only2', alias: 'Only-Two', audited: true, published: true, route_available: false, reason_code: 'publication_blocked', customer_available: false, customer_reason_code: 'model_not_priced' },
        ],
      },
    ],
  };
}

function catalog(accountId: string) {
  return {
    account_id: accountId, instance_id: '00000000-0000-4000-8000-0000000000aa',
    account_revision: 1, catalog_revision: 1, source_lock: LOCK, model_ids: ['up/Shared'],
    origin: 'manual_staging', state: 'approved', sync_state: 'manual', sync_error: null,
    approved_model_ids: ['up/Shared'], approved_aliases: [{ alias: 'Shared-Alias', model_id: 'up/Shared' }],
    route_preflight: [], publication_blockers: [], published: true, customer_visible: false,
    route_eligible: true, route_version: 7,
    published_models: [{ public_model: 'Shared-Alias', model_id: 'up/Shared', account_id: accountId }],
  };
}

const jsonResponse = (body: unknown, status = 200): Response => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
}) as unknown as Response;

type FetchCall = { url: string; method: string };
let calls: FetchCall[] = [];

function stubFetch(over: { projection?: unknown; status?: number; error?: string } = {}) {
  calls = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET' });
    if (url.startsWith('/api/plugins/account-catalog')) {
      if (over.status && over.status !== 200) return jsonResponse({ success: false, error: over.error }, over.status);
      return jsonResponse({ success: true, data: over.projection ?? projection() });
    }
    if (url.startsWith('/api/plugins/accounts/pre-enrollments/') && url.endsWith('/catalog')) {
      const id = url.split('/').slice(-2)[0];
      return jsonResponse({ success: true, data: { catalog: catalog(id) } });
    }
    throw new Error('Unexpected request: ' + url);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function LocationProbe(): JSX.Element {
  const location = useLocation();
  return <div data-testid="location">{location.pathname + location.search}</div>;
}

function renderPane(initial: string) {
  return render(
    <MemoryRouter initialEntries={[initial]}>
      <ModelReviewPane />
      <LocationProbe />
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  apiMocks.listTokens.mockClear();
  apiMocks.listGroups.mockClear();
});

describe('ModelReviewPane', () => {
  it('renders one row per (account, upstream model) with independent audited/published/route states', async () => {
    stubFetch();
    renderPane('/model-manage?tab=review');
    await screen.findByRole('table', { name: '账号模型审核' });

    const rows = Array.from(document.querySelectorAll('tr[data-model-key]'));
    expect(rows.map((row) => row.getAttribute('data-model-key'))).toEqual([
      `${A1}:up/Shared`, `${A2}:up/Shared`, `${A2}:up/Only2`,
    ]);
    const r1 = rows[0] as HTMLElement;
    const r2 = rows[1] as HTMLElement;
    const r3 = rows[2] as HTMLElement;
    expect(within(r1).getByText('账号一')).toBeTruthy();
    expect(within(r2).getByText('账号二')).toBeTruthy();
    expect(within(r1).getByText('已审核')).toBeTruthy();
    expect(within(r1).getByText('已发布')).toBeTruthy();
    expect(within(r1).getByText('路由可用')).toBeTruthy();
    // 已发布但路由不可用：三个状态互不冒充。
    expect(within(r2).getByText('已审核')).toBeTruthy();
    expect(within(r2).getByText('已发布')).toBeTruthy();
    expect(within(r2).getByText('路由不可用')).toBeTruthy();
    expect(within(r3).getByText(/同步最新/)).toBeTruthy();
    // 同别名跨来源线路：1/2。
    expect(within(r1).getByText('1/2')).toBeTruthy();
    expect(within(r2).getByText('1/2')).toBeTruthy();
    // 汇总徽标。
    expect(screen.getByText('共 3 行')).toBeTruthy();
    expect(screen.getByText('路由可用 1')).toBeTruthy();
    expect(screen.getByText('路由快照版本 7')).toBeTruthy();
    // 未选测试 Key/分组：不显示「对当前测试 Key 可用」列与测试 Key 列。
    expect(screen.queryByRole('columnheader', { name: '对当前测试 Key 可用' })).toBeNull();
    expect(screen.getByText('选择测试 Key 或分组后，会多出「对当前测试 Key 可用」一列；它与路由可用不是同一状态。')).toBeTruthy();
  });

  it('writes 来源/供应商/账号/公开别名 filters into the URL and filters rows', async () => {
    stubFetch();
    renderPane('/model-manage?tab=review');
    await screen.findByRole('table', { name: '账号模型审核' });

    fireEvent.change(screen.getByLabelText('按账号筛选'), { target: { value: A1 } });
    await waitFor(() => {
      expect(document.querySelectorAll('tr[data-model-key]')).toHaveLength(1);
    });
    expect(screen.getByTestId('location').textContent).toContain('account=' + A1);

    fireEvent.change(screen.getByLabelText('按公开别名筛选'), { target: { value: 'shared' } });
    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toContain('alias=shared');
      expect(document.querySelectorAll('tr[data-model-key]')).toHaveLength(1);
    });

    fireEvent.change(screen.getByLabelText('按公开别名筛选'), { target: { value: 'nope' } });
    await screen.findByText('当前筛选下没有账号模型行。');

    fireEvent.click(screen.getAllByRole('button', { name: '清除筛选' })[0]);
    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toBe('/model-manage?tab=review');
    });
    expect(document.querySelectorAll('tr[data-model-key]')).toHaveLength(3);
  });

  it('restores filters already committed in the URL on reload/back', async () => {
    stubFetch();
    renderPane(`/model-manage?tab=review&source=demo&provider=demo&account=${A2}&alias=only`);
    await screen.findByRole('table', { name: '账号模型审核' });
    expect((screen.getByLabelText('按来源筛选') as HTMLSelectElement).value).toBe('demo');
    expect((screen.getByLabelText('按供应商筛选') as HTMLSelectElement).value).toBe('demo');
    expect((screen.getByLabelText('按账号筛选') as HTMLSelectElement).value).toBe(A2);
    expect((screen.getByLabelText('按公开别名筛选') as HTMLInputElement).value).toBe('only');
    expect(document.querySelectorAll('tr[data-model-key]')).toHaveLength(1);
  });

  it('computes the customer-availability column only when a test key/group is selected', async () => {
    const fetchMock = stubFetch();
    renderPane('/model-manage?tab=review&key_id=key-1&group=default');
    await screen.findByRole('table', { name: '账号模型审核' });
    expect(screen.getByRole('columnheader', { name: '对当前测试 Key 可用' })).toBeTruthy();
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url]) =>
        String(url) === '/api/plugins/account-catalog?key_id=key-1&group=default')).toBe(true);
    });
    const rows = Array.from(document.querySelectorAll('tr[data-model-key]')) as HTMLElement[];
    expect(within(rows[0]).getByText('对当前测试 Key 可用')).toBeTruthy();
    expect(within(rows[1]).getByText('路由尚不可用')).toBeTruthy();
    expect(within(rows[2]).getByText('模型未定价')).toBeTruthy();
    // 测试 Key 下拉来自 api.listTokens(true)（管理员全量）。
    await waitFor(() => expect(apiMocks.listTokens).toHaveBeenCalledWith(true));
    expect(apiMocks.listGroups).toHaveBeenCalled();
  });

  it('focuses the exact row for a legacy account+model link and offers a precise back-link', async () => {
    stubFetch();
    renderPane(`/model-manage?tab=review&account=${A1}&model=Shared-Alias&fromProvider=00000000-0000-4000-8000-0000000000b1`);
    await screen.findByRole('table', { name: '账号模型审核' });
    const row = document.querySelector(`tr[data-model-key="${A1}:up/Shared"]`) as HTMLElement;
    expect(row).toBeTruthy();
    expect(row.className).toContain('mr-row-focused');
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(screen.getByText('已定位公开别名：')).toBeTruthy();
    const back = screen.getByRole('link', { name: '查看关联的账号' });
    expect(back.getAttribute('href')).toBe(
      `/channels?tab=provider-accounts&catalogAccount=${A1}&providerAccount=00000000-0000-4000-8000-0000000000b1`);
  });

  it('explains invalid, missing, revoked and unpublished legacy targets without falling back to the first row', async () => {
    stubFetch();
    renderPane(`/model-manage?tab=review&account=not-a-uuid`);
    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent)
      .toContain('链接参数无效或包含重复的账号/模型参数，无法定位指定的账号或模型。');
    expect(document.querySelector('tr[data-model-key]')).toBeNull();
    cleanup();

    stubFetch();
    renderPane('/model-manage?tab=review&account=00000000-0000-4000-8000-0000000000ff');
    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent).toContain('未找到链接指定的账号。');
    await screen.findByText('当前筛选下没有账号模型行。');
    cleanup();

    stubFetch();
    renderPane(`/model-manage?tab=review&account=${A2}&model=Only-Two`);
    await screen.findByText('已定位公开别名：');
    await waitFor(() => {
      expect(document.activeElement).toBe(document.querySelector(`tr[data-model-key="${A2}:up/Only2"]`));
    });
    cleanup();

    const unpublished = projection();
    const mutableModel = unpublished.accounts[1].models[1] as unknown as { published: boolean; published_aliases: string[] };
    mutableModel.published = false;
    mutableModel.published_aliases = [];
    (unpublished.aliases[1].sources[0] as unknown as { published: boolean }).published = false;
    stubFetch({ projection: unpublished });
    renderPane(`/model-manage?tab=review&account=${A2}&model=Only-Two`);
    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent).toContain('该公开别名尚未发布或已下架。');
    expect(document.querySelector('tr[data-model-key]')).toBeNull();
    cleanup();

    // Another alias on this same model goes live, but this link still targets Only-Two.
    mutableModel.published = true;
    mutableModel.published_aliases = ['Other-Live-Alias'];
    stubFetch({ projection: unpublished });
    renderPane(`/model-manage?tab=review&account=${A2}&model=Only-Two`);
    expect((await screen.findByRole('alert')).textContent).toContain('该公开别名尚未发布或已下架。');
    expect(document.querySelector('tr[data-model-key]')).toBeNull();
    cleanup();

    const revoked = projection();
    revoked.accounts[1].account_status = 'revoked';
    stubFetch({ projection: revoked });
    renderPane(`/model-manage?tab=review&account=${A2}`);
    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent).toContain('链接指定的账号已撤销，无法审核或发布。');
  });

  it('lists every registered identity including accounts with no enrollment or model; reads only', async () => {
    const data = projection();
    const id = '00000000-0000-4000-8000-0000000000b1';
    Object.assign(data.accounts[0], { tenant_id: 'one', models: [] });
    const base = { provider_account_id:id, tenant_id:'one', provider:'chat', plugin_id:'demo', generation:2, revision:6,
      label:'Shared name', status:'active', binding_state:'linked', catalog_account_id:A1 };
    stubFetch({ projection: { ...data, registry_accounts:[base,
      { ...base, provider_account_id:A2, tenant_id:'two', binding_state:'unlinked', catalog_account_id:null }] } });
    renderPane('/model-manage?tab=review');
    const directory = await screen.findByRole('region', { name:'插件账号' });
    const links = within(directory).getAllByRole('link', {name:'Shared name'});
    expect(links).toHaveLength(2);
    expect(screen.getByLabelText('按账号筛选').querySelector('option[value="'+A1+'"]')).not.toBeNull();
    fireEvent.click(links[0]);
    expect(await screen.findByRole('button', {name:'模型草稿'})).toBeTruthy();
    expect(screen.getByRole('link',{name:'前往账号页'}).getAttribute('href')).toContain('account='+id+'&tenant=one&provider=chat&generation=2');
    expect(document.querySelector('tr[data-model-key]')).toBeNull();
    expect(calls.every(r => r.url.includes('/account-catalog') && r.method === 'GET')).toBe(true);
  });

  it('rejects stale registry scope, mismatched enrollment and mismatched legacy origin without offering another row', async () => {
    const id = '00000000-0000-4000-8000-0000000000b1';
    const data = projection();
    Object.assign(data.accounts[0], { tenant_id:'one' });
    const dir = { provider_account_id:id, tenant_id:'one', provider:'chat', plugin_id:'demo', generation:2, revision:6,
      label:'Shared name', status:'active', binding_state:'linked', catalog_account_id:A1 };
    for (const query of [
      'registry_account='+id+'&tenant=one&provider=chat&generation=1',
      'registry_account='+id+'&tenant=one&provider=chat&generation=2&catalog_account='+A2,
      'account='+A1+'&fromProvider='+A2,
      'account='+A1+'&fromProvider='+id+'&fromProvider='+id,
    ]) {
      stubFetch({projection:{...data,registry_accounts:[dir]}});
      renderPane('/model-manage?tab=review&'+query);
      await screen.findByRole('alert');
      expect(document.querySelector('tr[data-model-key]')).toBeNull();
      expect(screen.queryByRole('button',{name:'模型草稿'})).toBeNull();
      expect(screen.queryByRole('link',{name:'前往账号页'})).toBeNull();
      cleanup();
    }
    stubFetch({projection:{...data,registry_accounts:[{...dir, tenant_id:'wrong'}]}});
    renderPane('/model-manage?tab=review');
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(document.querySelector('tr[data-model-key]')).toBeNull();
  });

  it('opens the review drawer with impact scope and the reused catalog editor; closing reloads the projection', async () => {
    const fetchMock = stubFetch();
    renderPane('/model-manage?tab=review');
    await screen.findByRole('table', { name: '账号模型审核' });
    const row = document.querySelector(`tr[data-model-key="${A1}:up/Shared"]`) as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: '审核' }));

    const drawer = await screen.findByTestId('model-review-drawer');
    expect(drawer.textContent).toContain('发布影响：');
    expect(drawer.textContent).toContain('下架影响：');
    expect(drawer.textContent).toContain('测试/运行验收：');
    expect(within(drawer).getByRole('region', { name: '公开别名与可用线路' })).toBeTruthy();
    expect(within(drawer).getByRole('region', { name: '模型草稿' })).toBeTruthy();
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url]) => String(url) === `/api/plugins/accounts/pre-enrollments/${A1}/catalog`)).toBe(true);
    });
    // 审核组件里的同步/发布控件复用既有组件；不误碰普通渠道控件。
    expect(within(drawer).getByRole('button', { name: '只读检查模型' })).toBeTruthy();

    const before = calls.filter((call) => call.url === '/api/plugins/account-catalog').length;
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByTestId('model-review-drawer')).toBeNull());
    await waitFor(() => {
      expect(calls.filter((call) => call.url === '/api/plugins/account-catalog').length).toBeGreaterThan(before);
    });
  });

  it('shows an explicit unavailable state for 404/503 instead of an empty table', async () => {
    stubFetch({ status: 404 });
    renderPane('/model-manage?tab=review');
    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent)
      .toContain('当前后端尚未提供账号模型目录投影接口（/api/plugins/account-catalog）。');
    expect(screen.queryByRole('table', { name: '账号模型审核' })).toBeNull();
    cleanup();

    stubFetch({ status: 503 });
    renderPane('/model-manage?tab=review');
    await screen.findByRole('status');
    expect(screen.getByText('当前部署未启用账号模型目录投影接口（503）。')).toBeTruthy();
    cleanup();

    // 契约：key_id 不存在时返回 404 "API key not found"（与接口未部署区分开）。
    stubFetch({ status: 404, error: 'API key not found' });
    renderPane('/model-manage?tab=review&key_id=stale-key');
    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent).toContain('测试 Key 不存在（HTTP 404），请重新选择测试 Key。');
  });
});
