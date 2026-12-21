import { expect, loginAsAdmin, loginAsUser, test } from './fixtures';
import {
  emptyPluginState,
  installPluginMock,
  type CatalogMock,
  type PluginMockState,
} from './pluginFixtures';

// 本地 API 桩只验证页面展示契约；不构成真实账号、真实上游或真实原包验收。
const sha = 'c'.repeat(64);

function fullState(): PluginMockState {
  const state = emptyPluginState();
  const lock = {
    id: 'pkg-agent', version: '1.0.0', target: 'wasm32-unknown-unknown',
    catalog_sha256: sha, archive_sha256: sha, archive_bytes: 1234,
  };
  state.sources = [{
    id: 'custom-source',
    url: 'https://plugins.example.test/catalog.json',
    revision: 3,
    trusted_keys: [{ key_id: 'key-1', public_key: 'pk-1' }, { key_id: 'key-2', public_key: 'pk-2' }],
    signature_format: 'a2a_task_v1',
    snapshot: {
      revision: 2,
      source_revision: 3,
      catalog_sha256: sha,
      fetched_at_utc_ms: 1700000000000,
      schema_version: 2,
      omitted_entries: 1,
      official_task_transport: true,
      upstream_discovery: {
        feed_kind: 'official',
        reported_revision: 2996,
        packages: [
          { id: 'pkg-agent', name: 'Agent One', family: 'agent', enabled: true, require_signed: true, status: 'listed_only', releases: [] },
          { id: 'pkg-web', name: 'Web One', family: 'web', enabled: true, status: 'listed_only', releases: [] },
          { id: 'pkg-task', name: 'Task One', family: 'scheduled_task', enabled: true, status: 'listed_only', releases: [] },
          { id: 'pkg-collector', name: 'Collector One', family: 'local_collector', enabled: false, status: 'upstream_disabled', releases: [] },
        ],
      },
      entries: [
        {
          id: 'entry-agent', name: 'Agent Entry', category: 'agent', enabled: true, omitted_releases: 0,
          releases: [{
            version: '1.0.0', enabled: true, prerelease: false, target: 'wasm32-unknown-unknown',
            asset_url: 'https://plugins.example.test/a.zip', size: 10, sha256: sha, signature: { state: 'present' },
          }],
        },
        { id: 'entry-web', name: 'Web Entry', category: 'web', enabled: true, omitted_releases: 0, releases: [] },
        { id: 'entry-task', name: 'Task Entry', category: 'scheduled_task', enabled: true, omitted_releases: 0, releases: [] },
        { id: 'entry-collector', name: 'Collector Entry', category: 'local_collector', enabled: true, omitted_releases: 0, releases: [] },
      ],
    },
  }];
  state.installs = [
    {
      plugin_id: 'plugin-agent', revision: 4, state: 'enabled', active_version: '2.0.0',
      versions: {
        '1.0.0': {
          version: '1.0.0', package_kind: 'provider_wasm', category: 'agent',
          verification_state: 'verified', signature_state: 'verified', installed: true, archive_sha256: sha,
          approval: {
            approved_by: 'admin', approved_at_utc_ms: 1, revision: 1, permissions_digest: sha,
            archive_sha256: sha, module_sha256: sha, signature_state: 'verified', permission_change_confirmed: false,
          },
          permissions: { requires: ['http.v1', 'catalog.v1'], origins: ['https://a.example.test'], helpers: [] },
        },
        '2.0.0': {
          version: '2.0.0', package_kind: 'provider_wasm', category: 'agent',
          verification_state: 'unsigned', signature_state: 'unsigned', installed: true, archive_sha256: sha,
          approval: {
            approved_by: 'admin', approved_at_utc_ms: 2, revision: 2, permissions_digest: sha,
            archive_sha256: sha, module_sha256: sha, signature_state: 'unsigned', permission_change_confirmed: false,
          },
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
  ];
  state.locks = [lock];
  state.accounts = [
    {
      id: 'acc-1', tenant_id: 'tenant-a', channel_id: 'chan-1', provider: 'provider-x',
      status: 'active', revision: 2, generation: 2, source_lock: lock,
      credential: { present: true, version: 2, updated_at_ms: 1000, expires_at_ms: 1700000000000 },
      dispatch: { eligible: true, reason: 'eligible' }, login_session: null,
    },
    {
      id: 'acc-2', tenant_id: 'tenant-a', channel_id: 'chan-1', provider: 'provider-y',
      status: 'pending_login', revision: 1, generation: 1, source_lock: lock,
      credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null },
      dispatch: { eligible: false, reason: 'login_pending' }, login_session: null,
    },
  ];
  state.preAccounts = [{
    id: 'pre-1', instance_id: '00000000-0000-4000-8000-000000000099', revision: 1,
    status: 'pre_enrolled', runtime_authorized: false, source_lock: lock,
  }];
  const catalog: CatalogMock = {
    account_id: 'pre-1', account_revision: 1, instance_id: '00000000-0000-4000-8000-000000000099',
    source_lock: lock, catalog_revision: 4, model_ids: ['model-a', 'model-b'],
    origin: 'plugin_sync', state: 'approved', approved_model_ids: ['model-a'],
    approved_aliases: [{ alias: 'public-a', model_id: 'model-a' }],
    sync_state: 'stale', sync_error: 'not_refreshed',
    route_preflight: [
      { model_id: 'model-a', route_eligible: false, reason: 'catalog_stale' },
      { model_id: 'model-b', route_eligible: false, reason: 'model_not_approved' },
    ],
    publication_blockers: ['catalog_stale'], published: false, customer_visible: false,
    route_eligible: false, route_version: 1, published_models: [],
  };
  state.catalogs = { 'pre-1': catalog };
  state.checkins = [
    {
      account_id: 'acc-1', plugin_id: 'plugin-agent', plugin_version: '2.0.0', package_digest: sha,
      account_revision: 2, account_active: true, history_count: 3,
      capability: { state: 'supported', reason: 'manifest_declares_checkin', method: 'checkin.claim', declared: null },
      plan: { cron: '0 8 * * *', timezone: 'Asia/Shanghai', auto_enabled: false, revision: 1, exists: true, updated_utc_ms: 1 },
      latest: {
        occurrence_day: '2026-12-20', due_utc_ms: 1, trigger: 'manual', status: 'confirmed',
        claimed_utc_ms: 1, started_utc_ms: null, finished_utc_ms: null,
        verification: { outcome: 'checked_in', at_utc_ms: 2 },
      },
    },
    {
      account_id: 'acc-2', plugin_id: 'plugin-web', plugin_version: '0.1.0', package_digest: sha,
      account_revision: 1, account_active: true, history_count: 0,
      capability: { state: 'unsupported', reason: 'provider_declares_no_checkin', method: null, declared: null },
      plan: { cron: '', timezone: '', auto_enabled: false, revision: 0, exists: false, updated_utc_ms: null },
      latest: null,
    },
  ];
  state.routeNetwork = {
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
        {
          public_model: 'public-model', model_id: 'model-a', account_id: 'acc-1', plugin_id: 'plugin-agent',
          plugin_version: '2.0.0', target: 'wasm32-unknown-unknown', catalog_revision: 4, route_version: 7,
          channel_id: 'ch-1', channel_name: 'Channel One', mode: 'ordinary', role: 'primary', priority: 10, weight: 1,
          eligible: true, reason: 'eligible',
        },
        {
          public_model: 'public-model', model_id: 'model-b', account_id: 'acc-2', plugin_id: 'plugin-web',
          plugin_version: '0.1.0', target: 'wasm32-unknown-unknown', catalog_revision: 1, route_version: 7,
          channel_id: 'ch-1', channel_name: 'Channel One', mode: 'ordinary', role: 'backup', priority: 5, weight: 2,
          eligible: false, reason: 'catalog_stale',
        },
      ],
    }],
  };
  state.routeHistories = {
    'ch-1': {
      channel_id: 'ch-1', current_revision: 3, route_version: 7, retention: 8,
      revisions: [
        { revision: 2, name: 'Channel One', mode: 'ordinary', accounts: [{}, {}] },
        { revision: 1, name: 'Older', mode: 'ordinary', accounts: [{}] },
      ],
    },
  };
  state.taskGrants = { grants: { 'task-alpha': true, 'task-beta': false }, grantedTasks: ['task-alpha'] };
  return state;
}

test('renders the full A2A plugin system view from live backend data without promoting previews to passed', async ({ page }) => {
  await loginAsAdmin(page);
  await installPluginMock(page, fullState());
  await page.goto('/plugin-system');

  await expect(page.getByRole('heading', { name: 'A2A 插件系统' })).toBeVisible();
  await expect(page.getByTestId('system-endpoint-sources')).toContainText('已读取');
  await expect(page.getByTestId('system-endpoint-route-network')).toContainText('已读取');

  // 四态：绝不出现插件族通过
  await expect(page.getByTestId('system-summary-total')).toContainText('6');
  await expect(page.getByTestId('system-summary-通过')).toContainText('0');
  await expect(page.getByTestId('system-summary-不适用')).toContainText('1');
  await expect(page.getByTestId('system-summary-阻塞')).toContainText('2');
  await expect(page.getByTestId('system-summary-未验证')).toContainText('3');

  await expect(page.getByTestId('system-family-verdict-agent_wasm')).toHaveText('阻塞');
  await expect(page.getByTestId('system-family-agent_wasm')).toContainText('存在已启用配置，但运行器未就绪（不参与路由）');
  await expect(page.getByTestId('system-family-verdict-web_wasm')).toHaveText('未验证');
  await expect(page.getByTestId('system-family-verdict-quickjs_task')).toHaveText('未验证');
  await expect(page.getByTestId('system-family-verdict-local_collector')).toHaveText('未验证');
  await expect(page.getByTestId('system-family-verdict-script_provider')).toHaveText('阻塞');
  await expect(page.getByTestId('system-family-verdict-magpie_non_provider')).toHaveText('不适用');

  // 来源与发现（后端快照数据，不硬编码）
  const source = page.getByTestId('system-source-custom-source');
  await expect(source).toContainText('https://plugins.example.test/catalog.json');
  await expect(source).toContainText('a2a_task_v1');
  await source.locator('.a2a-system-details > summary').click();
  await expect(source.getByTestId('system-catalog-entry-entry-agent')).toContainText('版本 1');
  await expect(source.getByTestId('system-discovery-pkg-agent')).toContainText('listed_only');
  await expect(source.getByText('上游发现条目（仅目录声明，不可安装）')).toBeVisible();

  // 安装：approved 不显示启用；单版本提示无法验证升级/回滚
  await expect(page.getByTestId('system-install-state-plugin-agent')).toContainText('已批准启用 · 运行器未就绪（不参与路由）');
  await expect(page.getByTestId('system-install-plugin-agent')).toContainText('多版本可用（可验证升级/回滚）');
  await expect(page.getByTestId('system-install-state-plugin-web')).toContainText('已批准安装 · 未启用');
  await expect(page.getByTestId('system-install-plugin-web')).toContainText('仅单版本（升级/回滚无法验证）');

  // 账号、模型、签到、任务
  await expect(page.getByTestId('system-account-acc-1')).toContainText('已授权');
  await expect(page.getByTestId('system-account-acc-1')).toContainText('可参与新派发');
  await expect(page.getByTestId('system-account-acc-2')).toContainText('尚未完成登录，不能参与派发');
  const catalog = page.getByTestId('system-catalog-pre-1');
  await expect(catalog).toContainText('同步已过期');
  await expect(catalog).toContainText('上游未刷新模型目录，已保留旧草稿并标记过期');
  await expect(catalog).toContainText('模型同步已过期，请重新同步或手工暂存');
  await expect(catalog).toContainText('未发布');
  await expect(page.getByTestId('system-checkin-acc-1')).toContainText('支持签到');
  await expect(page.getByTestId('system-checkin-acc-2')).toContainText('不支持签到');
  await expect(page.getByTestId('system-checkin-acc-2')).toContainText('插件声明不提供签到。');
  await expect(page.getByTestId('system-task-grants')).toContainText('task-alpha');

  // 路由主备 / 排除原因 / 历史修订
  await expect(page.getByTestId('system-route-summary')).toContainText('路由版本：7');
  await expect(page.getByTestId('system-route-summary')).toContainText('主备：1 / 1');
  const channel = page.getByTestId('system-route-channel-ch-1');
  await expect(channel).toContainText('可回滚修订：2 / 保留 8');
  await expect(channel).toContainText('账号已撤销');
  const model = page.getByTestId('system-route-model-public-model');
  await expect(model).toContainText('可参与路由');
  await expect(model).toContainText('模型同步已过期，请重新同步或手工暂存');

  // 能力权限与缺口快照
  await expect(page.getByTestId('system-capabilities')).toContainText('http.v1 × 2');
  await expect(page.getByTestId('system-gap-total')).toContainText('193');
  await expect(page.getByTestId('system-guardrail')).toContainText('真实账号/真实上游验收数：0');

  // 导航
  const pageNav = page.getByTestId('plugin-system-page');
  await expect(pageNav.getByRole('link', { name: '返回插件总览' })).toHaveAttribute('href', '/plugin-center');
  await expect(pageNav.getByRole('link', { name: '兼容矩阵' })).toHaveAttribute('href', '/plugin-compatibility');
});

test('renders the full A2A plugin system view in English', async ({ page }) => {
  await loginAsAdmin(page, { language: 'en' });
  await installPluginMock(page, fullState());
  await page.goto('/plugin-system');

  await expect(page.getByRole('heading', { name: 'A2A plugin system' })).toBeVisible();
  await expect(page.getByTestId('system-family-verdict-agent_wasm')).toHaveText('Blocked');
  await expect(page.getByTestId('system-family-verdict-web_wasm')).toHaveText('Unverified');
  await expect(page.getByTestId('system-family-verdict-script_provider')).toHaveText('Blocked');
  await expect(page.getByTestId('system-family-verdict-magpie_non_provider')).toHaveText('N/A');
  await expect(page.getByTestId('system-summary-未验证')).toContainText('3');
  await expect(page.getByText('Live data sources and integration state')).toBeVisible();
  await expect(page.getByTestId('system-checkin-acc-2')).toContainText('Plugin declares no check-in support.');
});

test('keeps disabled and not-integrated endpoints distinct from empty or passed', async ({ page }) => {
  await loginAsAdmin(page);
  await installPluginMock(page, fullState());
  await page.route('**/api/plugins/sources', route => route.fulfill({
    status: 503, contentType: 'application/json', body: JSON.stringify({ success: false, error: 'disabled' }),
  }));
  await page.route('**/api/plugins/installs', route => route.fulfill({
    status: 404, contentType: 'application/json', body: JSON.stringify({ success: false, error: 'not integrated' }),
  }));
  await page.goto('/plugin-system');

  await expect(page.getByTestId('system-endpoint-sources')).toContainText('当前部署未启用');
  await expect(page.getByTestId('system-endpoint-installs')).toContainText('后端尚未接入（404）');
  await expect(page.getByTestId('system-sources')).toContainText('该接口返回 503');
  await expect(page.getByTestId('system-sources')).not.toContainText('尚未配置插件来源。');
  await expect(page.getByTestId('system-installs')).toContainText('后端尚未接入该接口（404）');
  await expect(page.getByTestId('system-installs')).not.toContainText('暂无插件安装记录。');
  await expect(page.getByTestId('system-summary-通过')).toContainText('0');
  await expect(page.getByTestId('system-family-verdict-agent_wasm')).toHaveText('阻塞');
});

test('non-admin deep links to the A2A plugin system page never fetch private plugin data', async ({ page }) => {
  await loginAsUser(page);
  const privateRequests: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/plugins/') || path === '/api/plugin-task-grants') privateRequests.push(path);
  });
  await page.goto('/plugin-system');
  await expect(page.getByRole('heading', { name: '无权访问' })).toBeVisible();
  expect(privateRequests).toEqual([]);
});
