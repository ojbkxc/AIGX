import { expect, loginAsAdmin, loginAsUser, test } from './fixtures';
import {
  INSTANCE_ID,
  emptyPluginState,
  installPluginMock,
  type CatalogMock,
  type LockRecord,
} from './pluginFixtures';

const accountId = '00000000-0000-4000-8000-000000000001';
const lock: LockRecord = {
  id: 'agent2api-wasm-atomcode',
  version: '0.1.0-beta.2',
  target: 'wasm32-unknown-unknown',
  catalog_sha256: 'a'.repeat(64),
  archive_sha256: 'b'.repeat(64),
  archive_bytes: 100,
};

function mixedState() {
  const state = emptyPluginState();
  state.hostAvailable = false;
  state.sources = [{
    id: 'community', url: 'https://plugins.example.test/catalog.json', revision: 2, trusted_keys: [],
    snapshot: {
      revision: 5, source_revision: 2, catalog_sha256: 'a'.repeat(64), fetched_at_utc_ms: 1,
      schema_version: 2, entries: [], omitted_entries: 0,
    },
  }];
  state.installs = [
    {
      plugin_id: 'atomcode', revision: 3, state: 'approved', active_version: null,
      versions: {
        '0.1.0-beta.2': {
          version: '0.1.0-beta.2', package_kind: 'provider_wasm', category: 'agent',
          verification_state: 'unsigned', signature_state: 'unsigned', archive_sha256: 'b'.repeat(64),
          installed: false,
        },
      },
    },
    {
      plugin_id: 'deepseek-web', revision: 4, state: 'enabled', active_version: '0.1.0-beta.1',
      versions: {
        '0.1.0-beta.1': {
          version: '0.1.0-beta.1', package_kind: 'provider_wasm', category: 'web',
          verification_state: 'verified', signature_state: 'verified', archive_sha256: 'b'.repeat(64),
          installed: true,
        },
      },
    },
  ];
  state.accounts = [
    {
      id: 'acct-1', tenant_id: 'tenant-a', channel_id: 'ch-1', provider: 'agent2api-wasm-atomcode',
      status: 'pending_login', revision: 2, generation: 1,
      credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null },
      dispatch: { eligible: false, reason: 'login_pending' }, source_lock: lock, login_session: null,
    },
    {
      id: 'acct-2', tenant_id: 'tenant-a', channel_id: 'ch-2', provider: 'agent2api-wasm-deepseek-web',
      status: 'active', revision: 3, generation: 1,
      credential: { present: true, version: 1, updated_at_ms: 1, expires_at_ms: Date.now() + 600000 },
      dispatch: { eligible: true, reason: 'eligible' }, source_lock: lock, login_session: null,
    },
  ];
  state.checkins = [
    {
      account_id: 'acct-1', plugin_id: 'agent2api-wasm-atomcode', plugin_version: '0.1.0-beta.2',
      package_digest: 'c'.repeat(64), account_revision: 2, account_active: true,
      capability: { state: 'unsupported', reason: 'provider_declares_no_checkin', method: null, declared: null },
      plan: { cron: '0 8 * * *', timezone: 'Asia/Shanghai', auto_enabled: false, revision: 0, exists: false, updated_utc_ms: null },
      latest: null, history_count: 0,
    },
    {
      account_id: 'acct-2', plugin_id: 'agent2api-wasm-deepseek-web', plugin_version: '0.1.0-beta.1',
      package_digest: 'c'.repeat(64), account_revision: 3, account_active: true,
      capability: { state: 'supported', reason: 'declared_checkin', method: 'manual', declared: null },
      plan: { cron: '0 8 * * *', timezone: 'Asia/Shanghai', auto_enabled: true, revision: 1, exists: true, updated_utc_ms: 2 },
      latest: {
        occurrence_day: '2026-12-18', due_utc_ms: 1, trigger: 'manual', status: 'confirmed',
        claimed_utc_ms: 1, started_utc_ms: 1, finished_utc_ms: 2,
        verification: { outcome: 'checked_in', at_utc_ms: 2 },
      },
      history_count: 1,
    },
  ];
  state.locks = [lock];
  state.preAccounts = [{
    id: accountId, instance_id: INSTANCE_ID, revision: 3, status: 'pre_enrolled',
    runtime_authorized: false, source_lock: lock,
  }];
  const catalog: CatalogMock = {
    account_id: accountId, account_revision: 3, instance_id: INSTANCE_ID, source_lock: lock,
    catalog_revision: 2, model_ids: ['Claude/Model'], origin: 'manual_staging', state: 'draft',
    approved_model_ids: [], approved_aliases: [], sync_state: 'stale', sync_error: 'not_refreshed',
    route_preflight: [{ model_id: 'Claude/Model', route_eligible: false, reason: 'model_not_approved' }],
    publication_blockers: ['model_not_approved', 'catalog_stale'],
    published: false, customer_visible: false, route_eligible: false, route_version: 0, published_models: [],
  };
  state.catalogs[accountId] = catalog;
  return state;
}

test('shows one real status with actionable next steps and never shows approved installs as enabled', async ({ page }) => {
  await loginAsAdmin(page);
  const state = mixedState();
  await installPluginMock(page, state);
  await page.goto('/plugin-center');
  await expect(page.getByRole('heading', { name: '插件总览', level: 1 })).toBeVisible();

  const install = page.getByTestId('overview-install-atomcode');
  await expect(install).toBeVisible();
  await expect(install.locator('.aigx-plugin-icon img')).toHaveAttribute('src', '/providers/atomcode.png');
  await expect(page.getByTestId('overview-install-state-atomcode')).toHaveText('已批准安装 · 未启用');
  await expect(install.getByText('待批准启用')).toBeVisible();
  await expect(install.getByText('已启用', { exact: true })).toHaveCount(0);

  const enabled = page.getByTestId('overview-install-deepseek-web');
  const deepseekIcon = enabled.locator('.aigx-plugin-icon img');
  await expect(deepseekIcon).toHaveAttribute('src', '/providers/deepseek.png');
  await deepseekIcon.scrollIntoViewIfNeeded();
  await expect.poll(() => deepseekIcon.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await expect(page.getByTestId('overview-install-state-deepseek-web'))
    .toHaveText('已批准启用 · 运行器未就绪（不参与路由）');
  await expect(enabled.getByText('已启用', { exact: true })).toHaveCount(0);
  await expect(page.getByText('运行器未就绪（不参与路由）', { exact: true })).toBeVisible();
  await expect(page.getByTestId('overview-source-community')).toContainText('目录快照 v5');

  const pending = page.getByTestId('overview-account-acct-1');
  await expect(pending).toContainText('待登录');
  await expect(pending).toContainText('尚未完成登录，不能参与派发');
  await expect(pending.getByRole('link', { name: '前往账号 →' }))
    .toHaveAttribute('href', '/channels?tab=provider-accounts');
  const active = page.getByTestId('overview-account-acct-2');
  await expect(active).toContainText('已授权');
  await expect(active).toContainText('可参与新派发');

  const unsupported = page.getByTestId('overview-checkin-acct-1');
  await expect(unsupported).toContainText('不支持签到');
  await expect(unsupported).toContainText('插件声明不提供签到。');
  await expect(unsupported).toContainText('自动签到关闭');
  await expect(unsupported).toContainText('此插件/账号未提供上游签到（不适用，不当作失败，也不阻塞推理）。');
  const supported = page.getByTestId('overview-checkin-acct-2');
  await expect(supported).toContainText('支持签到');
  await expect(supported).toContainText('已确认签到成功');
  await expect(supported).toContainText('自动签到已开启');
  await expect(page.getByText('运行器未就绪：不会执行签到', { exact: true })).toBeVisible();

  const model = page.getByTestId(`overview-model-${accountId}`);
  await expect(model).toContainText('审核状态：草稿');
  await expect(model).toContainText('同步状态：同步已过期');
  await expect(model).toContainText('未发布 · 不进入客户模型列表或路由');
  await expect(model).toContainText('客户规则不可见');
  await expect(model).toContainText('当前无可路由模型');
  await expect(model).toContainText('模型尚未审核通过');
  await expect(model).toContainText('模型同步已过期，请重新同步或手工暂存');
  await expect(model).toContainText('模型同步失败：上游未刷新模型目录，已保留旧草稿并标记过期');
  await expect(model.getByRole('link', { name: '前往模型审核 →' }).first())
    .toHaveAttribute('href', '/model-manage?tab=review');
  const preflight = page.getByTestId(`overview-preflight-${accountId}-Claude/Model`);
  await expect(preflight).toContainText('模型未审核通过');
  await expect(preflight.getByRole('link', { name: '前往模型审核 →' }))
    .toHaveAttribute('href', '/model-manage?tab=review');

  const route = page.getByTestId(`overview-route-${accountId}-Claude/Model`);
  await expect(route).toContainText('模型未审核通过');
  await expect(route.getByRole('link', { name: '前往模型审核 →' })).toBeVisible();
  await expect(page.getByTestId('overview-routing')).toContainText('可路由模型：0');
  await expect(page.getByTestId('overview-routing')).toContainText('被排除模型：1');
  await expect(page.getByTestId('overview-routing'))
    .toContainText('客户 API（/v1/models）与网页当前没有已发布的插件模型；未发布模型不会出现。');

  await expect(page.getByTestId('overview-evidence')).toContainText('已记录 1 条来源固定证据。');
  await expect(page.getByTestId('overview-compat-summary')).toContainText('原包行数：17');
  await expect(page.getByTestId('overview-compat-summary')).toContainText('通过：0');

  await page.getByTestId('overview-endpoints').locator('summary').click();
  await expect(page.getByTestId('overview-endpoint-sources')).toContainText('已读取');
  await expect(page.getByTestId('overview-endpoint-installs')).toContainText('已读取');
  await expect(page.getByTestId('overview-endpoint-accounts')).toContainText('已读取');
  await expect(page.getByTestId('overview-endpoint-checkins')).toContainText('已读取');
  await expect(page.getByTestId('overview-endpoint-source-locks')).toContainText('/api/plugins/package/source-locks');
});

test('distinguishes 503 disabled, 404 not integrated and errors instead of showing empty states', async ({ page }) => {
  await loginAsAdmin(page);
  await page.route('**/api/plugins/sources', route => route.fulfill({ status: 404, json: { success: false } }));
  await page.route('**/api/plugins/installs', route => route.fulfill({ status: 503, json: { success: false } }));
  await page.route('**/api/plugins/provider-accounts', route => route.fulfill({ status: 500, json: { success: false } }));
  await page.route('**/api/plugins/checkins', route => route.fulfill({ status: 404, json: { success: false } }));
  await page.route('**/api/plugins/accounts/pre-enrollments', route => route.fulfill({ status: 503, json: { success: false } }));
  await page.route('**/api/plugins/package/source-locks', route => route.fulfill({
    json: { success: true, data: { mode: 'offline_source_evidence', locks: [] } },
  }));
  await page.goto('/plugin-center');

  const center = page.getByTestId('overview-center');
  await expect(center).toContainText('后端尚未接入该接口（404），相关能力未验证。');
  await expect(center).toContainText('该接口返回 503：当前部署未启用，不能视为空列表或已就绪。');
  await expect(center).not.toContainText('尚未配置插件源。');
  await expect(center).not.toContainText('暂无插件安装记录。');

  const accounts = page.getByTestId('overview-accounts');
  await expect(accounts).toContainText('读取失败（HTTP 500）。');
  await expect(accounts).not.toContainText('暂无插件供应账号。');

  const checkins = page.getByTestId('overview-checkins');
  await expect(checkins).toContainText('后端尚未接入该接口（404），相关能力未验证。');
  await expect(checkins).not.toContainText('暂无上游签到账号。');

  const models = page.getByTestId('overview-models');
  await expect(models).toContainText('该接口返回 503：当前部署未启用，不能视为空列表或已就绪。');
  await expect(models).not.toContainText('暂无账号预登记与模型草稿。');

  await page.getByTestId('overview-endpoints').locator('summary').click();
  await expect(page.getByTestId('overview-endpoint-sources')).toContainText('后端尚未接入（404）');
  await expect(page.getByTestId('overview-endpoint-installs')).toContainText('当前部署未启用');
  await expect(page.getByTestId('overview-endpoint-accounts')).toContainText('读取失败');
  await expect(page.getByTestId('overview-endpoint-checkins')).toContainText('后端尚未接入（404）');
  await expect(page.getByTestId('overview-endpoint-pre-enrollments')).toContainText('当前部署未启用');
  await expect(page.getByTestId('overview-endpoint-source-locks')).toContainText('已读取');
});

test('renders the overview in English with empty states', async ({ page }) => {
  await loginAsAdmin(page, { language: 'en' });
  await installPluginMock(page, emptyPluginState());
  await page.goto('/plugin-center');
  await expect(page.getByRole('heading', { name: 'Plugin overview', level: 1 })).toBeVisible();
  await expect(page.getByText('No plugin sources configured yet.')).toBeVisible();
  await expect(page.getByText('No plugin install records yet.')).toBeVisible();
  await expect(page.getByText('No plugin provider accounts yet.')).toBeVisible();
  await expect(page.getByText('No upstream check-in accounts yet.')).toBeVisible();
  await expect(page.getByText('No account pre-enrollments or model drafts yet.')).toBeVisible();
  await expect(page.getByText('No source lock evidence recorded yet.')).toBeVisible();
});

test('does not fetch installation data for a non-admin deep link', async ({ page }) => {
  await loginAsUser(page);
  const adminRequests: string[] = [];
  page.on('request', request => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.startsWith('/api/plugins/')) adminRequests.push(pathname);
  });
  await page.goto('/plugin-installations');
  await expect(page.getByRole('heading', { name: '无权访问', level: 1 })).toBeVisible();
  expect(adminRequests).toEqual([]);
});
