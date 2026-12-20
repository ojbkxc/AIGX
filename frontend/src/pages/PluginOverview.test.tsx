import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PluginOverview from './PluginOverview';
import matrixJson from '../lib/plugin-compatibility.json';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (value: string) => value }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

type Reply = { status: number; body?: unknown };

function stubFetch(handler: (url: string) => Reply | undefined) {
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const reply = handler(url) ?? { status: 404, body: { success: false } };
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      json: async () => reply.body ?? { success: false },
    };
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

const sha = 'a'.repeat(64);
const hash = 'b'.repeat(64);
const accountId = '00000000-0000-4000-8000-000000000001';
const sourceLock = {
  id: 'agent2api-wasm-atomcode', version: '0.1.0-beta.2', target: 'wasm32-unknown-unknown',
  catalog_sha256: sha, archive_sha256: hash, archive_bytes: 100,
};

function ok(data: unknown): Reply {
  return { status: 200, body: { success: true, data } };
}

function healthyBackend(overrides: Partial<Record<string, Reply>> = {}) {
  return (url: string): Reply | undefined => {
    if (overrides[url]) return overrides[url];
    if (url === '/api/plugins/sources') {
      return ok({
        mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false,
        sources: [{
          id: 'community', url: 'https://plugins.example.test/catalog.json', revision: 2, trusted_keys: [],
          snapshot: {
            revision: 5, source_revision: 2, catalog_sha256: sha, fetched_at_utc_ms: 1,
            schema_version: 2, entries: [], omitted_entries: 0,
          },
        }],
      });
    }
    if (url === '/api/plugins/installs') {
      return ok({
        mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false,
        installs: [
          {
            plugin_id: 'atomcode', revision: 3, state: 'approved', active_version: null,
            versions: {
              '0.1.0-beta.2': {
                version: '0.1.0-beta.2', package_kind: 'provider_wasm', category: 'agent',
                verification_state: 'unsigned', signature_state: 'unsigned', archive_sha256: hash, installed: false,
              },
            },
          },
          {
            plugin_id: 'deepseek-web', revision: 4, state: 'enabled', active_version: '0.1.0-beta.1',
            versions: {
              '0.1.0-beta.1': {
                version: '0.1.0-beta.1', package_kind: 'provider_wasm', category: 'web',
                verification_state: 'verified', signature_state: 'verified', archive_sha256: hash, installed: true,
              },
            },
          },
        ],
      });
    }
    if (url === '/api/plugins/provider-accounts') {
      return ok({
        accounts: [
          {
            id: 'acct-1', tenant_id: 'tenant-a', channel_id: 'ch-1', provider: 'agent2api-wasm-atomcode',
            status: 'pending_login', revision: 2, generation: 1,
            credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null },
            dispatch: { eligible: false, reason: 'login_pending' },
          },
          {
            id: 'acct-2', tenant_id: 'tenant-a', channel_id: 'ch-2', provider: 'agent2api-wasm-deepseek-web',
            status: 'active', revision: 3, generation: 1,
            credential: { present: true, version: 1, updated_at_ms: 1, expires_at_ms: Date.now() + 600000 },
            dispatch: { eligible: true, reason: 'eligible' },
          },
        ],
      });
    }
    if (url === '/api/plugins/checkins') {
      return ok({
        mode: 'admin_upstream_checkin', customer_checkin_separate: true, auto_checkin_default: false,
        host_available: false,
        accounts: [
          {
            account_id: 'acct-1', plugin_id: 'agent2api-wasm-atomcode', plugin_version: '0.1.0-beta.2',
            package_digest: sha, account_revision: 2, account_active: true,
            capability: { state: 'unsupported', reason: 'provider_declares_no_checkin', method: null, declared: null },
            plan: { cron: '0 8 * * *', timezone: 'Asia/Shanghai', auto_enabled: false, revision: 0, exists: false, updated_utc_ms: null },
            latest: null, history_count: 0,
          },
          {
            account_id: 'acct-2', plugin_id: 'agent2api-wasm-deepseek-web', plugin_version: '0.1.0-beta.1',
            package_digest: sha, account_revision: 3, account_active: true,
            capability: { state: 'supported', reason: 'declared_checkin', method: 'manual', declared: null },
            plan: { cron: '0 8 * * *', timezone: 'Asia/Shanghai', auto_enabled: true, revision: 1, exists: true, updated_utc_ms: 2 },
            latest: {
              occurrence_day: '2026-12-18', due_utc_ms: 1, trigger: 'manual', status: 'confirmed',
              claimed_utc_ms: 1, started_utc_ms: 1, finished_utc_ms: 2,
              verification: { outcome: 'checked_in', at_utc_ms: 2 },
            },
            history_count: 1,
          },
        ],
      });
    }
    if (url === '/api/plugins/accounts/pre-enrollments') {
      return ok({
        accounts: [{
          id: accountId, instance_id: '00000000-0000-4000-8000-000000000002',
          revision: 3, status: 'pre_enrolled', runtime_authorized: false, source_lock: sourceLock,
        }],
      });
    }
    if (url.endsWith('/catalog')) {
      return ok({
        catalog: {
          account_id: accountId, account_revision: 3, instance_id: '00000000-0000-4000-8000-000000000002',
          source_lock: sourceLock, catalog_revision: 2, model_ids: ['Claude/Model'], origin: 'manual_staging',
          state: 'draft', approved_model_ids: [], approved_aliases: [],
          sync_state: 'stale', sync_error: 'not_refreshed',
          route_preflight: [{ model_id: 'Claude/Model', route_eligible: false, reason: 'model_not_approved' }],
          publication_blockers: ['model_not_approved', 'catalog_stale'],
          published: false, customer_visible: false, route_eligible: false, route_version: 0, published_models: [],
        },
      });
    }
    if (url === '/api/plugins/package/source-locks') {
      return ok({ mode: 'offline_source_evidence', locks: [sourceLock] });
    }
    return undefined;
  };
}

function renderPage() {
  return render(
    <MemoryRouter>
      <PluginOverview />
    </MemoryRouter>,
  );
}

describe('PluginOverview unified states', () => {
  it('reports native upstream rows as discovery rather than zero installable entries', async () => {
    stubFetch(healthyBackend({
      '/api/plugins/sources': ok({
        sources:[{id:'official',url:'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json',revision:1,
          snapshot:{revision:2,catalog_sha256:sha,schema_version:1,entries:[],upstream_discovery:{packages:[{},{}]}}}],
      }),
    }));
    render(<MemoryRouter><PluginOverview /></MemoryRouter>);
    const row=await screen.findByTestId('overview-source-official');
    expect(within(row).getByText('仅发现').nextElementSibling?.textContent).toBe('2');
    expect(within(row).queryByText('目录条目数')).toBeNull();
  });

  it('does not promote an enabled install to verified when only global runner readiness is known', async () => {
    stubFetch(healthyBackend({
      '/api/plugins/installs': ok({
        mode:'plugin_install_state',runner_attached:true,runtime_authorized:true,
        installs:[
          {plugin_id:'fixture-a',state:'enabled',revision:2,active_version:'1.0.0',versions:{'1.0.0':{installed:true}}},
          {plugin_id:'fixture-b',state:'approved',revision:1,active_version:null,versions:{'1.0.0':{installed:false}}},
        ],
      }),
    }));
    render(<MemoryRouter><PluginOverview /></MemoryRouter>);
    expect(await screen.findByText('运行器已接入')).toBeTruthy();
    expect(screen.getByTestId('overview-install-state-fixture-a').textContent).toBe('配置已启用 · 此版本运行状态未核验');
    expect(screen.getByTestId('overview-install-state-fixture-b').textContent).toBe('已批准安装 · 未启用');
    expect(screen.queryByText('已启用',{exact:true})).toBeNull();
  });

  it('shows the same real state across center, accounts, check-in, models and routing with actionable next steps', async () => {
    stubFetch(healthyBackend());
    renderPage();

    const install = await screen.findByTestId('overview-install-atomcode');
    expect(within(install).getByTestId('overview-install-state-atomcode').textContent)
      .toBe('已批准安装 · 未启用');
    expect(within(install).queryByText('已启用')).toBeNull();
    expect(within(install).getByText('待批准启用')).toBeTruthy();
    expect(within(install).getByText('前往安装管理 →').getAttribute('href'))
      .toBe('/plugin-installations');

    const enabled = screen.getByTestId('overview-install-deepseek-web');
    expect(within(enabled).getByTestId('overview-install-state-deepseek-web').textContent)
      .toBe('已批准启用 · 运行器未就绪（不参与路由）');
    expect(within(enabled).queryByText('已启用')).toBeNull();
    expect(screen.getByText('运行器未就绪（不参与路由）')).toBeTruthy();

    const pendingAccount = screen.getByTestId('overview-account-acct-1');
    expect(within(pendingAccount).getByText('待登录')).toBeTruthy();
    expect(within(pendingAccount).getByText('尚未完成登录，不能参与派发')).toBeTruthy();
    expect(within(pendingAccount).getByText('前往插件账号 →').getAttribute('href'))
      .toBe('/channels?tab=provider-accounts');
    const activeAccount = screen.getByTestId('overview-account-acct-2');
    expect(within(activeAccount).getByText('已授权')).toBeTruthy();
    expect(within(activeAccount).getByText('可参与新派发')).toBeTruthy();

    const unsupported = screen.getByTestId('overview-checkin-acct-1');
    expect(within(unsupported).getByText('不支持签到')).toBeTruthy();
    expect(within(unsupported).getByText('插件声明不提供签到。')).toBeTruthy();
    expect(within(unsupported).getByText('自动签到关闭')).toBeTruthy();
    expect(within(unsupported).getByText('此插件/账号未提供上游签到（不适用，不当作失败，也不阻塞推理）。')).toBeTruthy();
    const supported = screen.getByTestId('overview-checkin-acct-2');
    expect(within(supported).getByRole('link', { name: /查看此账号的上游签到/ }).getAttribute('href'))
      .toBe('/channels/checkins?account=acct-2');
    expect(within(supported).getByText('支持签到')).toBeTruthy();
    expect(within(supported).getByText(/已确认签到成功/)).toBeTruthy();
    expect(within(supported).getByText('自动签到已开启')).toBeTruthy();
    expect(screen.getByText('运行器未就绪：不会执行签到')).toBeTruthy();

    const model = await screen.findByTestId(`overview-model-${accountId}`);
    expect(within(model).getByText(/审核状态/).textContent).toContain('草稿');
    expect(within(model).getByText(/同步状态/).textContent).toContain('同步已过期');
    expect(within(model).getByText('未发布 · 不进入客户模型列表或路由')).toBeTruthy();
    expect(within(model).getByText('客户规则不可见')).toBeTruthy();
    expect(within(model).getByText('当前无可路由模型')).toBeTruthy();
    expect(within(model).getByText(/模型同步失败/)).toBeTruthy();
    expect(within(model).getByText('模型尚未审核通过')).toBeTruthy();
    expect(within(model).getByText('模型同步已过期，请重新同步或手工暂存')).toBeTruthy();
    expect(within(model).getAllByText('前往模型审核 →').every(link =>
      link.getAttribute('href') === '/channels?tab=plugin-accounts')).toBe(true);

    const preflight = screen.getByTestId(`overview-preflight-${accountId}-Claude/Model`);
    expect(within(preflight).getByText('模型未审核通过')).toBeTruthy();
    expect(within(preflight).getByText('前往模型审核 →').getAttribute('href'))
      .toBe('/channels?tab=plugin-accounts');

    const route = screen.getByTestId(`overview-route-${accountId}-Claude/Model`);
    expect(within(route).getByText('模型未审核通过')).toBeTruthy();
    expect(within(route).getByText('前往模型审核 →')).toBeTruthy();
    expect(screen.getByText('可路由模型：0')).toBeTruthy();
    expect(screen.getByText('被排除模型：1')).toBeTruthy();
    expect(screen.getByText('客户 API（/v1/models）与网页当前没有已发布的插件模型；未发布模型不会出现。'))
      .toBeTruthy();

    expect(screen.getByText('已记录 {{count}} 条来源固定证据。')).toBeTruthy();
    const compatSummary = screen.getByTestId('overview-compat-summary');
    expect(compatSummary.textContent).toContain(`原包行数：${matrixJson.rows.length}`);
    expect(compatSummary.textContent).toContain('通过：0');
    expect(screen.getByTestId('overview-endpoint-sources').textContent).toContain('已读取');
    expect(screen.getByTestId('overview-endpoint-source-locks').textContent).toContain('/api/plugins/package/source-locks');
  });

  it('distinguishes 503 disabled, 404 not integrated and errors without treating them as empty', async () => {
    stubFetch(healthyBackend({
      '/api/plugins/sources': { status: 404 },
      '/api/plugins/installs': { status: 503 },
      '/api/plugins/provider-accounts': { status: 500 },
      '/api/plugins/checkins': { status: 404 },
      '/api/plugins/accounts/pre-enrollments': { status: 503 },
      '/api/plugins/package/source-locks': ok({ mode: 'offline_source_evidence', locks: [] }),
    }));
    renderPage();

    const center = screen.getByTestId('overview-center');
    await waitFor(() => expect(within(center).getByText(/后端尚未接入该接口（404）/)).toBeTruthy());
    expect(within(center).getByText(/该接口返回 503：当前部署未启用，不能视为空列表或已就绪。/)).toBeTruthy();
    expect(within(center).queryByText('尚未配置插件源。')).toBeNull();
    expect(within(center).queryByText('暂无插件安装记录。')).toBeNull();

    const accounts = screen.getByTestId('overview-accounts');
    await waitFor(() => expect(within(accounts).getByText(/读取失败（HTTP \{\{status\}\}）/)).toBeTruthy());
    expect(within(accounts).queryByText('暂无插件供应账号。')).toBeNull();

    const checkins = screen.getByTestId('overview-checkins');
    await waitFor(() => expect(within(checkins).getByText(/后端尚未接入该接口（404）/)).toBeTruthy());
    expect(within(checkins).queryByText('暂无上游签到账号。')).toBeNull();

    const models = screen.getByTestId('overview-models');
    await waitFor(() => expect(within(models).getByText(/该接口返回 503/)).toBeTruthy());
    expect(within(models).queryByText('暂无账号预登记与模型草稿。')).toBeNull();

    expect(screen.getByTestId('overview-endpoint-sources').textContent).toContain('后端尚未接入（404）');
    expect(screen.getByTestId('overview-endpoint-installs').textContent).toContain('当前部署未启用');
    expect(screen.getByTestId('overview-endpoint-accounts').textContent).toContain('读取失败');
    expect(screen.getByTestId('overview-endpoint-checkins').textContent).toContain('后端尚未接入（404）');
    expect(screen.getByTestId('overview-endpoint-pre-enrollments').textContent).toContain('当前部署未启用');
    expect(screen.getByTestId('overview-endpoint-source-locks').textContent).toContain('已读取');
    expect(screen.getByText('尚未记录来源固定证据。')).toBeTruthy();
  });

  it('reloads every endpoint on demand', async () => {
    const fetchMock = stubFetch(healthyBackend());
    renderPage();
    await screen.findByTestId('overview-source-community');
    const before = fetchMock.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: '刷新状态' }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(before + 5));
    expect(await screen.findByTestId(`overview-model-${accountId}`)).toBeTruthy();
  });

  it('uses per-install runner flags for exact install state and keeps global flags as a separate scope', async () => {
    stubFetch(healthyBackend({
      '/api/plugins/installs': ok({
        mode: 'plugin_install_state', runner_attached: true, runtime_authorized: false,
        installs: [
          { plugin_id: 'ready-plugin', state: 'enabled', revision: 2, active_version: '1.0.0',
            runner_attached: true, runtime_authorized: true, updatable: false, update_status: 'up_to_date',
            versions: { '1.0.0': { version: '1.0.0', category: 'agent', installed: true } } },
          { plugin_id: 'attached-only', state: 'enabled', revision: 2, active_version: '1.0.0',
            runner_attached: true, runtime_authorized: false, updatable: false, update_status: 'up_to_date',
            versions: { '1.0.0': { version: '1.0.0', category: 'agent', installed: true } } },
          { plugin_id: 'not-attached', state: 'enabled', revision: 2, active_version: '1.0.0',
            runner_attached: false, runtime_authorized: false, updatable: false, update_status: 'up_to_date',
            versions: { '1.0.0': { version: '1.0.0', category: 'agent', installed: true } } },
        ],
      }),
    }));
    renderPage();
    await screen.findByTestId('overview-install-ready-plugin');
    expect(screen.getByTestId('overview-install-state-ready-plugin').textContent).toBe('已启用');
    expect(screen.getByTestId('overview-install-state-attached-only').textContent)
      .toBe('已批准启用 · 运行器未就绪（不参与路由）');
    expect(screen.getByTestId('overview-install-runner-attached-only').textContent)
      .toBe('单个插件运行器已接入但尚未就绪');
    expect(screen.getByTestId('overview-install-state-not-attached').textContent)
      .toBe('已批准启用 · 运行器未就绪（不参与路由）');
    expect(screen.queryByTestId('overview-install-runner-not-attached')).toBeNull();
    expect(screen.queryByTestId('overview-install-runner-ready-plugin')).toBeNull();
  });

  it('surfaces verified update candidates without claiming an automatic upgrade', async () => {
    stubFetch(healthyBackend({
      '/api/plugins/installs': ok({
        mode: 'plugin_install_state', runner_attached: true, runtime_authorized: true,
        installs: [{
          plugin_id: 'updatable-plugin', state: 'enabled', revision: 3, active_version: '1.0.0',
          runner_attached: true, runtime_authorized: true,
          updatable: true, update_status: 'updatable',
          update: { current_version: '1.0.0', candidate_version: '1.2.0', source_id: 'community',
            archive_sha256: hash, archive_bytes: 100, already_approved: false },
          versions: { '1.0.0': { version: '1.0.0', category: 'agent', installed: true } },
        }],
      }),
    }));
    renderPage();
    const row = await screen.findByTestId('overview-install-updatable-plugin');
    const badge = within(row).getByTestId('overview-install-update-updatable-plugin');
    expect(badge.textContent).toBe('可更新 {{version}}');
    expect(within(row).getByText('仅检查到新版本，未自动升级；请前往安装管理核验与更新。')).toBeTruthy();
    expect(within(row).queryByText(/已升级/)).toBeNull();
  });

  it('accepts catalogs at the backend limit instead of failing on the old 32-model cap', async () => {
    const models = Array.from({ length: 40 }, (_, index) => `model-${index}`);
    const published = models.slice(0, 35).map(model => ({ public_model: `public-${model}`, model_id: model, account_id: accountId }));
    stubFetch(healthyBackend({
      [`/api/plugins/accounts/pre-enrollments/${accountId}/catalog`]: ok({
        catalog: {
          account_id: accountId, account_revision: 3, instance_id: '00000000-0000-4000-8000-000000000002',
          source_lock: sourceLock, catalog_revision: 2, model_ids: models, origin: 'manual_staging',
          state: 'approved', approved_model_ids: models, approved_aliases: published.map(row => ({ alias: row.public_model, model_id: row.model_id })),
          sync_state: 'fresh', sync_error: null,
          route_preflight: models.map(model => ({ model_id: model, route_eligible: true, reason: 'eligible' })),
          publication_blockers: [],
          published: true, customer_visible: true, route_eligible: true, route_version: 4, published_models: published,
        },
      }),
    }));
    renderPage();
    const model = await screen.findByTestId(`overview-model-${accountId}`);
    expect(within(model).queryByText(/读取失败/)).toBeNull();
    expect(within(model).getByText(/逐模型路由预演/).textContent).toContain('（40）');
    expect(within(model).getByText(/已发布模型：/).textContent).toContain('public-model-34');
    expect(screen.getByText('可路由模型：40')).toBeTruthy();
  });

  it('links excluded reasons to the page where they can actually be fixed', async () => {
    stubFetch(healthyBackend({
      [`/api/plugins/accounts/pre-enrollments/${accountId}/catalog`]: ok({
        catalog: {
          account_id: accountId, account_revision: 3, instance_id: '00000000-0000-4000-8000-000000000002',
          source_lock: sourceLock, catalog_revision: 2, model_ids: ['needs-validation', 'needs-channel'], origin: 'manual_staging',
          state: 'approved', approved_model_ids: ['needs-validation', 'needs-channel'], approved_aliases: [],
          sync_state: 'fresh', sync_error: null,
          route_preflight: [
            { model_id: 'needs-validation', route_eligible: false, reason: 'validation_missing' },
            { model_id: 'needs-channel', route_eligible: false, reason: 'shared_authority_unavailable' },
          ],
          publication_blockers: ['validation_missing', 'shared_authority_unavailable'],
          published: false, customer_visible: false, route_eligible: false, route_version: 0, published_models: [],
        },
      }),
    }));
    renderPage();
    const route = await screen.findByTestId(`overview-route-${accountId}-needs-validation`);
    expect(within(route).getByText('缺少原包运行验收')).toBeTruthy();
    expect(within(route).getByRole('link').getAttribute('href')).toBe('/channels?tab=plugin-accounts');
    const channel = screen.getByTestId(`overview-route-${accountId}-needs-channel`);
    expect(within(channel).getByText('尚未配置可用路由渠道')).toBeTruthy();
    expect(within(channel).getByRole('link').getAttribute('href')).toBe('/routing?tab=plugins');
    const model = screen.getByTestId(`overview-model-${accountId}`);
    const blockers = within(model).getByRole('list', { name: '发布阻塞原因' });
    const blockerItems = within(blockers).getAllByRole('listitem');
    expect(blockerItems.map(item => item.textContent)).toEqual([
      '缺少原包运行验收 前往模型审核 →',
      '尚未配置可用路由渠道 查看路由网络 →',
    ]);
    expect(within(blockerItems[0]).getByRole('link').getAttribute('href')).toBe('/channels?tab=plugin-accounts');
    expect(within(blockerItems[1]).getByRole('link').getAttribute('href')).toBe('/routing?tab=plugins');
    expect(within(model).queryByText('共享授权存储尚未接入')).toBeNull();
  });

  it('points to the unified workspace and keeps compact next-step links without the old rail', async () => {
    stubFetch(healthyBackend());
    renderPage();
    expect(await screen.findByTestId('plugin-overview-page')).toBeTruthy();

    // 职责：总览只做只读状态与证据，写操作统一去插件工作区 / 安装管理。
    expect(screen.getByRole('link', { name: '前往插件工作区' }).getAttribute('href')).toBe('/plugin-workspace');
    // 旧 view=… 插件 rail 已从总览移除（避免与工作区六类 rail 重复）。
    expect(document.querySelector('.plugin-rail')).toBeNull();
    // 下一步入口保留真实跳转（e2e 依赖这些链接名），但不再重复长说明。
    expect(screen.getByRole('link', { name: '插件安装管理' }).getAttribute('href')).toBe('/plugin-installations');
    expect(screen.getByRole('link', { name: '兼容矩阵' }).getAttribute('href')).toBe('/plugin-compatibility');
    expect(screen.getByRole('link', { name: '插件定时任务' }).getAttribute('href')).toBe('/plugin-tasks');
  });
});
