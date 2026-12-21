import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PluginSystemCompatibility from './PluginSystemCompatibility';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (value: string) => value }) }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const sha = 'b'.repeat(64);

type Spec = { status?: number; body?: unknown };
type PathMap = Record<string, Spec>;

function ok(data: unknown): Spec {
  return { status: 200, body: { success: true, data } };
}

function stubFetch(map: PathMap) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String(input);
    const path = new URL(url, 'http://localhost').pathname;
    calls.push(path);
    const spec = map[path] ?? { status: 404, body: { success: false, error: 'not found' } };
    const status = spec.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => spec.body,
    };
  }));
  return calls;
}

function fullData(): PathMap {
  return {
    '/api/plugins/sources': ok({
      mode: 'plugin_source_configuration',
      install_approved: false,
      runtime_authorized: false,
      sources: [{
        id: 'custom-source',
        url: 'https://plugins.example.test/catalog.json',
        revision: 3,
        trusted_keys: [{ key_id: 'key-1', public_key: 'pk' }],
        signature_format: 'a2a_task_v1',
        snapshot: {
          revision: 2,
          source_revision: 3,
          catalog_sha256: sha,
          fetched_at_utc_ms: 1700000000000,
          schema_version: 2,
          omitted_entries: 0,
          upstream_discovery: {
            feed_kind: 'official',
            reported_revision: 2996,
            packages: [
              { id: 'pkg-agent', name: 'Agent One', family: 'agent', enabled: true, require_signed: true, status: 'listed_only', releases: [] },
              { id: 'pkg-task', name: 'Task One', family: 'scheduled_task', enabled: true, status: 'listed_only', releases: [] },
            ],
          },
          entries: [
            {
              id: 'entry-agent', name: 'Agent Entry', category: 'agent', enabled: true, omitted_releases: 0,
              releases: [{ version: '1.0.0', enabled: true, prerelease: false, target: 'wasm32-unknown-unknown', asset_url: 'https://plugins.example.test/a.zip', size: 10, sha256: sha, signature: { state: 'present' } }],
            },
            { id: 'entry-web', name: 'Web Entry', category: 'web', enabled: true, omitted_releases: 0, releases: [] },
            { id: 'entry-task', name: 'Task Entry', category: 'scheduled_task', enabled: true, omitted_releases: 0, releases: [] },
            { id: 'entry-collector', name: 'Collector Entry', category: 'local_collector', enabled: true, omitted_releases: 0, releases: [] },
          ],
        },
      }],
    }),
    '/api/plugins/installs': ok({
      mode: 'plugin_install_state',
      runner_attached: false,
      runtime_authorized: false,
      installs: [
        {
          plugin_id: 'plugin-agent', revision: 4, state: 'enabled', active_version: '2.0.0',
          versions: {
            '1.0.0': {
              version: '1.0.0', package_kind: 'provider_wasm', category: 'agent',
              verification_state: 'verified', signature_state: 'verified', installed: true, archive_sha256: sha,
              approval: { approved_by: 'admin', approved_at_utc_ms: 1, revision: 1, permissions_digest: sha, archive_sha256: sha, module_sha256: sha, signature_state: 'verified', permission_change_confirmed: false },
              permissions: { requires: ['http.v1', 'catalog.v1'], origins: ['https://a.example.test'], helpers: [] },
            },
            '2.0.0': {
              version: '2.0.0', package_kind: 'provider_wasm', category: 'agent',
              verification_state: 'unsigned', signature_state: 'unsigned', installed: true, archive_sha256: sha,
              approval: { approved_by: 'admin', approved_at_utc_ms: 2, revision: 2, permissions_digest: sha, archive_sha256: sha, module_sha256: sha, signature_state: 'unsigned', permission_change_confirmed: false },
              permissions: { requires: ['http.v1'], origins: [], helpers: ['desktop.read.v1'] },
            },
          },
        },
        {
          plugin_id: 'plugin-web', revision: 1, state: 'approved', active_version: null,
          versions: {
            '0.1.0': {
              version: '0.1.0', package_kind: 'provider_wasm', category: 'web',
              verification_state: 'unsigned', signature_state: 'unsigned', installed: true, archive_sha256: sha,
            },
          },
        },
        {
          plugin_id: 'plugin-task', revision: 2, state: 'disabled', active_version: null,
          versions: {
            '1.0.0': {
              version: '1.0.0', package_kind: 'scheduled_task', category: 'scheduled_task',
              verification_state: 'layout_rejected', signature_state: 'not_checked', installed: true, archive_sha256: sha,
            },
          },
        },
      ],
    }),
    '/api/plugins/package/source-locks': ok({
      mode: 'offline_source_evidence',
      locks: [{ id: 'entry-agent', version: '1.0.0', archive_sha256: sha, archive_bytes: 10 }],
    }),
    '/api/plugins/accounts/pre-enrollments': ok({
      accounts: [{
        id: 'pre-1', instance_id: 'inst', revision: 1, status: 'pre_enrolled', runtime_authorized: false,
        source_lock: { id: 'entry-agent', version: '1.0.0', target: 'wasm32-unknown-unknown', catalog_sha256: sha, archive_sha256: sha, archive_bytes: 10 },
      }],
    }),
    '/api/plugins/accounts/pre-enrollments/pre-1/catalog': ok({
      catalog: {
        catalog_revision: 4, model_ids: ['model-a', 'model-b'], state: 'approved', sync_state: 'stale', sync_error: 'not_refreshed',
        approved_model_ids: ['model-a'], approved_aliases: [{ alias: 'public-a', model_id: 'model-a' }],
        route_preflight: [
          { model_id: 'model-a', route_eligible: false, reason: 'catalog_stale' },
          { model_id: 'model-b', route_eligible: false, reason: 'model_not_approved' },
        ],
        publication_blockers: ['catalog_stale'], published: false, customer_visible: false, route_eligible: false,
        route_version: 1, published_models: [],
      },
    }),
    '/api/plugins/provider-accounts': ok({
      mode: 'provider_accounts',
      accounts: [{
        id: 'acc-1', tenant_id: 'tenant-a', channel_id: 'chan-1', provider: 'provider-x', status: 'active', revision: 2, generation: 2,
        credential: { present: true, expires_at_ms: 1700000000000 },
        dispatch: { eligible: true, reason: 'eligible' },
        login_session: null,
      }, {
        id: 'acc-2', tenant_id: 'tenant-a', channel_id: 'chan-1', provider: 'provider-y', status: 'pending_login', revision: 1, generation: 1,
        credential: { present: false, expires_at_ms: null },
        dispatch: { eligible: false, reason: 'login_pending' },
        login_session: { kind: 'login', phase: 'pending' },
      }],
    }),
    '/api/plugins/checkins': ok({
      mode: 'admin_upstream_checkin', customer_checkin_separate: true, auto_checkin_default: false, host_available: true,
      accounts: [{
        account_id: 'acc-1', plugin_id: 'plugin-agent', plugin_version: '2.0.0', package_digest: sha,
        account_revision: 2, account_active: true, history_count: 3,
        capability: { state: 'supported', reason: 'manifest_declares_checkin', method: 'checkin.claim', declared: null },
        plan: { cron: '0 8 * * *', timezone: 'Asia/Shanghai', auto_enabled: false, revision: 1, exists: true, updated_utc_ms: 1 },
        latest: { occurrence_day: '2026-12-20', due_utc_ms: 1, trigger: 'manual', status: 'confirmed', claimed_utc_ms: 1, started_utc_ms: null, finished_utc_ms: null, verification: { outcome: 'checked_in', at_utc_ms: 2 } },
      }, {
        account_id: 'acc-2', plugin_id: 'plugin-web', plugin_version: '0.1.0', package_digest: sha,
        account_revision: 1, account_active: true, history_count: 0,
        capability: { state: 'unsupported', reason: 'provider_declares_no_checkin', method: null, declared: null },
        plan: { cron: '', timezone: '', auto_enabled: false, revision: 0, exists: false, updated_utc_ms: null },
        latest: null,
      }],
    }),
    '/api/plugin-task-grants': ok({ grantedTasks: ['task-alpha'], grants: { 'task-alpha': true, 'task-beta': false } }),
    '/api/plugins/route-network': ok({
      network: {
        route_version: 7,
        runner_ready: false,
        channels: [{
          channel_id: 'ch-1', name: 'Channel One', mode: 'ordinary', revision: 3,
          accounts: [
            { account_id: 'acc-1', role: 'primary', priority: 10, weight: 1, available: true, account_status: 'active', reason: null },
            { account_id: 'acc-2', role: 'backup', priority: 5, weight: 2, available: false, account_status: 'revoked', reason: 'account_revoked' },
          ],
        }],
        models: [{
          public_model: 'public-model',
          candidates: [
            { public_model: 'public-model', model_id: 'model-a', account_id: 'acc-1', plugin_id: 'plugin-agent', plugin_version: '2.0.0', target: 'wasm32-unknown-unknown', catalog_revision: 4, route_version: 7, channel_id: 'ch-1', channel_name: 'Channel One', mode: 'ordinary', role: 'primary', priority: 10, weight: 1, eligible: true, reason: 'eligible' },
            { public_model: 'public-model', model_id: 'model-b', account_id: 'acc-2', plugin_id: 'plugin-web', plugin_version: '0.1.0', target: 'wasm32-unknown-unknown', catalog_revision: 1, route_version: 7, channel_id: 'ch-1', channel_name: 'Channel One', mode: 'ordinary', role: 'backup', priority: 5, weight: 2, eligible: false, reason: 'catalog_stale' },
          ],
        }],
      },
    }),
    '/api/plugins/route-channels/ch-1/history': ok({
      history: {
        channel_id: 'ch-1', current_revision: 3, route_version: 7, retention: 8,
        revisions: [
          { revision: 2, name: 'Channel One', mode: 'ordinary', accounts: [{}, {}] },
          { revision: 1, name: 'Older', mode: 'ordinary', accounts: [{}] },
        ],
      },
    }),
  };
}

function renderPage() {
  return render(
    <MemoryRouter>
      <PluginSystemCompatibility />
    </MemoryRouter>,
  );
}

describe('PluginSystemCompatibility page', () => {
  it('renders every plugin family and live subsystem state from backend data without promoting to passed', async () => {
    stubFetch(fullData());
    renderPage();

    await screen.findByTestId('system-family-matrix');
    const page = screen.getByTestId('plugin-system-page');
    expect(within(page).getByRole('heading', { name: 'A2A 插件系统' })).toBeTruthy();

    // 四态汇总：没有任何通过；script provider 阻塞；非 provider 不适用
    await screen.findByTestId('system-endpoint-sources');
    expect(screen.getByTestId('system-summary-total').textContent).toContain('6');
    expect(screen.getByTestId('system-summary-通过').textContent).toContain('0');
    expect(screen.getByTestId('system-summary-不适用').textContent).toContain('1');
    expect(screen.getByTestId('system-summary-阻塞').textContent).toContain('2');

    expect(screen.getByTestId('system-family-verdict-agent_wasm').textContent).toBe('阻塞');
    expect(screen.getByTestId('system-family-verdict-web_wasm').textContent).toBe('未验证');
    expect(screen.getByTestId('system-family-verdict-quickjs_task').textContent).toBe('未验证');
    expect(screen.getByTestId('system-family-verdict-local_collector').textContent).toBe('未验证');
    expect(screen.getByTestId('system-family-verdict-script_provider').textContent).toBe('阻塞');
    expect(screen.getByTestId('system-family-verdict-magpie_non_provider').textContent).toBe('不适用');

    const agentRow = screen.getByTestId('system-family-agent_wasm');
    expect(agentRow.textContent).toContain('存在已启用配置，但运行器未就绪（不参与路由）');
    expect(agentRow.textContent).toContain('运行健康未核验');

    // 来源与发现来自后端，不靠硬编码
    const sourceRow = screen.getByTestId('system-source-custom-source');
    expect(sourceRow.textContent).toContain('https://plugins.example.test/catalog.json');
    expect(sourceRow.textContent).toContain('信任密钥');
    expect(sourceRow.textContent).toContain('a2a_task_v1');
    expect(within(sourceRow).getByTestId('system-catalog-entry-entry-agent')).toBeTruthy();
    expect(within(sourceRow).getByTestId('system-discovery-pkg-agent').textContent).toContain('listed_only');
    expect(within(sourceRow).getByText(/上游发现条目（仅目录声明，不可安装）/)).toBeTruthy();

    // 安装：approved 不显示为已启用；enabled 但运行器未就绪
    const installAgent = screen.getByTestId('system-install-plugin-agent');
    expect(within(installAgent).getByTestId('system-install-state-plugin-agent').textContent)
      .toContain('已批准启用 · 运行器未就绪（不参与路由）');
    expect(installAgent.textContent).toContain('多版本可用（可验证升级/回滚）');
    const installWeb = screen.getByTestId('system-install-plugin-web');
    expect(within(installWeb).getByTestId('system-install-state-plugin-web').textContent)
      .toContain('已批准安装 · 未启用');
    expect(within(installWeb).getByText('仅单版本（升级/回滚无法验证）')).toBeTruthy();

    // 账号与派发原因
    const acc1 = screen.getByTestId('system-account-acc-1');
    expect(acc1.textContent).toContain('已授权');
    expect(acc1.textContent).toContain('可参与新派发');
    const acc2 = screen.getByTestId('system-account-acc-2');
    expect(acc2.textContent).toContain('待登录');
    expect(acc2.textContent).toContain('尚未完成登录，不能参与派发');

    // 模型草稿：同步过期 + 阻塞原因，未发布
    const catalog = screen.getByTestId('system-catalog-pre-1');
    expect(catalog.textContent).toContain('同步已过期');
    expect(catalog.textContent).toContain('上游未刷新模型目录，已保留旧草稿并标记过期');
    expect(catalog.textContent).toContain('模型同步已过期，请重新同步或手工暂存');
    expect(catalog.textContent).toContain('未发布');
    expect(catalog.textContent).toContain('model-a');

    // 签到：不支持不作失败；任务授权
    const checkinSupported = screen.getByTestId('system-checkin-acc-1');
    expect(checkinSupported.textContent).toContain('支持签到');
    expect(checkinSupported.textContent).toContain('已确认签到成功');
    const checkinUnsupported = screen.getByTestId('system-checkin-acc-2');
    expect(checkinUnsupported.textContent).toContain('不支持签到');
    expect(checkinUnsupported.textContent).toContain('插件声明不提供签到。');
    expect(screen.getByTestId('system-task-grants').textContent).toContain('task-alpha');

    // 路由：主备、排除原因、历史修订可回滚数
    const routeSummary = screen.getByTestId('system-route-summary');
    expect(routeSummary.textContent).toContain('路由版本：7');
    expect(routeSummary.textContent).toContain('可参与：1');
    expect(routeSummary.textContent).toContain('已排除：1');
    const channel = screen.getByTestId('system-route-channel-ch-1');
    expect(channel.textContent).toContain('可回滚修订：2 / 保留 8');
    expect(channel.textContent).toContain('primary');
    expect(channel.textContent).toContain('backup');
    expect(channel.textContent).toContain('账号已撤销');
    const routeModel = screen.getByTestId('system-route-model-public-model');
    expect(routeModel.textContent).toContain('可参与路由');
    expect(routeModel.textContent).toContain('模型同步已过期，请重新同步或手工暂存');

    // 能力权限汇总（来自已安装版本）
    const capabilities = screen.getByTestId('system-capabilities');
    expect(capabilities.textContent).toContain('http.v1 × 2');
    expect(capabilities.textContent).toContain('desktop.read.v1 × 1');

    // 缺口矩阵快照
    expect(screen.getByTestId('system-gap-total').textContent).toContain('193');
    expect(screen.getByTestId('system-gap-domain-A').textContent).toContain('8');
    expect(screen.getByTestId('system-guardrail').textContent).toContain('真实账号/真实上游验收数：0');
  });

  it('shows 503/404/error distinctly instead of empty or passed', async () => {
    stubFetch({
      '/api/plugins/sources': { status: 503, body: { success: false, error: 'disabled' } },
      '/api/plugins/installs': { status: 404, body: { success: false, error: 'missing' } },
      '/api/plugins/package/source-locks': { status: 500, body: { success: false, error: 'boom' } },
      '/api/plugins/accounts/pre-enrollments': ok({ accounts: [] }),
      '/api/plugins/provider-accounts': ok({ accounts: [] }),
      '/api/plugins/checkins': ok({ host_available: false, accounts: [] }),
      '/api/plugin-task-grants': ok({ grantedTasks: [], grants: {} }),
      '/api/plugins/route-network': ok({ network: { route_version: 0, runner_ready: false, channels: [], models: [] } }),
    });
    renderPage();

    await screen.findByTestId('system-endpoint-sources');
    const endpointBox = screen.getByTestId('system-endpoints');
    expect(within(endpointBox).getByTestId('system-endpoint-sources').textContent).toContain('当前部署未启用');
    expect(within(endpointBox).getByTestId('system-endpoint-installs').textContent).toContain('后端尚未接入（404）');
    expect(within(endpointBox).getByTestId('system-endpoint-source-locks').textContent).toContain('读取失败');
    expect(within(endpointBox).getByTestId('system-endpoint-catalogs').textContent).toContain('已读取');

    expect(screen.getByTestId('system-summary-通过').textContent).toContain('0');
    expect(screen.getByTestId('system-family-verdict-agent_wasm').textContent).toBe('阻塞');
    const sourcesSection = screen.getByTestId('system-sources');
    expect(sourcesSection.textContent).toContain('当前部署未启用');
    expect(sourcesSection.textContent).not.toContain('尚未配置插件来源。');
    const installsSection = screen.getByTestId('system-installs');
    expect(installsSection.textContent).toContain('后端尚未接入该接口（404）');
    expect(installsSection.textContent).not.toContain('暂无插件安装记录。');
  });

  it('treats malformed payloads as read failures, not empty data', async () => {
    stubFetch({
      '/api/plugins/sources': ok({ sources: 'bad' }),
      '/api/plugins/installs': ok({ installs: 'bad' }),
      '/api/plugins/package/source-locks': ok({ locks: 'bad' }),
      '/api/plugins/accounts/pre-enrollments': ok({ accounts: 'bad' }),
      '/api/plugins/provider-accounts': ok({ accounts: 'bad' }),
      '/api/plugins/checkins': ok({ accounts: 'bad' }),
      '/api/plugin-task-grants': ok({ grantedTasks: 'bad' }),
      '/api/plugins/route-network': ok({ network: { channels: 'bad', models: [] } }),
    });
    renderPage();

    await screen.findByTestId('system-endpoint-sources');
    const endpointBox = screen.getByTestId('system-endpoints');
    expect(within(endpointBox).getByTestId('system-endpoint-sources').textContent).toContain('读取失败');
    expect(within(endpointBox).getByTestId('system-endpoint-installs').textContent).toContain('读取失败');
    expect(within(endpointBox).getByTestId('system-endpoint-route-network').textContent).toContain('读取失败');
    expect(screen.getByTestId('system-summary-通过').textContent).toContain('0');
    expect(screen.getByTestId('system-family-verdict-agent_wasm').textContent).toBe('阻塞');
  });
});
