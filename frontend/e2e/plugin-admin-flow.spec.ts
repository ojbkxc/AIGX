import { createHash } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, loginAsAdmin, test } from './fixtures';
import { emptyPluginState, installPluginMock } from './pluginFixtures';

/**
 * 完整插件管理页面流（stateful mock）。
 *
 * 本分支（feat/plugin-ga-ui）已有页面：插件文件检查（离线来源固定）、插件总览
 * （/plugin-center，统一状态与下一步）、插件账号预登记（真实预登记/撤销/草稿）。
 * 其余步骤的 UI 位于同事分支（PluginCenter / PluginProviderAccounts /
 * PluginAccountCheckin / models-routing 扩展），尚未合入本分支；因此这些步骤
 * 通过同源 fetch 调用同一套 stateful mock 端点推进，再由真实页面状态断言每一
 * 步结果。合入后应把这些 adminFetch 调用替换为对应页面的真实按钮点击（稳定
 * data-testid 已在页面添加），并由 lead/verifier 用真实后端 + 隔离上游复跑。
 * mock 不作为最终验收。
 */

async function adminFetch<T = Record<string, unknown>>(
  page: Page,
  path: string,
  method: 'POST' | 'PUT',
  body: Record<string, unknown>,
): Promise<T> {
  const response = await page.evaluate(async ({ path: requestPath, method: requestMethod, body: requestBody }) => {
    const result = await fetch(requestPath, {
      method: requestMethod,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer e2e-token' },
      body: JSON.stringify(requestBody),
    });
    const parsed: unknown = await result.json().catch(() => null);
    return { status: result.status, parsed };
  }, { path, method, body });
  expect(response.status, `${method} ${path}`).toBe(200);
  const envelope = response.parsed as { success?: boolean; data?: T } | null;
  expect(envelope?.success, `${method} ${path} success`).toBe(true);
  return envelope?.data as T;
}

const MAINTENANCE = '/settings?tab=about&section=settings-sec-maintenance';

test('admin flow: source evidence → approve → account auth → check-in/sync → review/publish → revoke/rollback', async ({ page }) => {
  await loginAsAdmin(page);
  const state = emptyPluginState();
  await installPluginMock(page, state);

  // 1) 添加/固定来源：真实管理页面（插件文件检查 → 目录与安装包一致性检查）
  const catalogBuffer = Buffer.from(JSON.stringify({ schemaVersion: 2, plugins: [] }));
  const archiveBuffer = Buffer.from('PK\x03\x04atomcode-fixture-archive-bytes');
  const catalogSha = createHash('sha256').update(catalogBuffer).digest('hex');
  await page.goto(MAINTENANCE);
  const panel = page.getByRole('region', { name: '插件文件检查' });
  await panel.getByText('目录与安装包一致性检查', { exact: true }).click();
  await panel.getByLabel('目录 JSON 文件').setInputFiles({
    name: 'catalog.json', mimeType: 'application/json', buffer: catalogBuffer,
  });
  await panel.getByLabel('提供商 WASM ZIP 文件').setInputFiles({
    name: 'package.zip', mimeType: 'application/zip', buffer: archiveBuffer,
  });
  await panel.getByLabel('插件标识', { exact: true }).fill('agent2api-wasm-atomcode');
  await panel.getByLabel('插件版本', { exact: true }).fill('0.1.0-beta.2');
  await panel.getByLabel('预期目录 SHA-256', { exact: true }).fill(catalogSha);
  await panel.getByRole('button', { name: '核对目录与安装包' }).click();
  await expect(panel.getByText('文件与指定版本一致。未批准安装或运行。', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: '保存固定记录' }).click();
  await expect(panel.getByText('已保存离线固定记录。')).toBeVisible();
  expect(state.locks).toHaveLength(1);
  expect(state.locks[0].id).toBe('agent2api-wasm-atomcode');

  // 1b) 插件中心源配置（P2 端点；待 PluginCenter 页面合入后改为真实页面按钮）
  const savedSource = await adminFetch<{ source: { revision: number } }>(
    page, '/api/plugins/sources/community', 'PUT',
    { url: 'https://plugins.example.test/catalog.json', trusted_keys: [], expected_revision: 0 },
  );
  const refreshed = await adminFetch<{ source: { revision: number; snapshot: { revision: number } } }>(
    page, '/api/plugins/sources/community/refresh', 'POST',
    { expected_revision: savedSource.source.revision },
  );
  await adminFetch(page, '/api/plugins/sources/community/verify', 'POST', {
    plugin_id: 'agent2api-wasm-atomcode',
    version: '0.1.0-beta.2',
    expected_source_revision: refreshed.source.revision,
    expected_snapshot_revision: refreshed.source.snapshot.revision,
  });

  // 2) 批准安装：待审核/已批准不能显示为启用
  await adminFetch(page, '/api/plugins/installs/agent2api-wasm-atomcode/approve', 'POST', {
    source_id: 'community', version: '0.1.0-beta.2', expected_install_revision: 0,
    expected_preview_revision: 1, acknowledge_unsigned: true, confirm_permission_change: false,
  });
  await page.goto('/plugin-center');
  await expect(page.getByTestId('overview-source-community')).toContainText('目录快照 v1');
  const installRow = page.getByTestId('overview-install-agent2api-wasm-atomcode');
  await expect(installRow).toBeVisible();
  await expect(page.getByTestId('overview-install-state-agent2api-wasm-atomcode'))
    .toHaveText('已批准安装 · 未启用');
  await expect(installRow.getByText('已启用', { exact: true })).toHaveCount(0);
  await expect(installRow.getByText('待批准启用')).toBeVisible();

  await adminFetch(page, '/api/plugins/installs/agent2api-wasm-atomcode/enable', 'POST', {
    expected_revision: state.installs[0].revision, version: '0.1.0-beta.2',
  });
  await page.getByRole('button', { name: '刷新状态' }).click();
  await expect(page.getByTestId('overview-install-state-agent2api-wasm-atomcode'))
    .toHaveText('已批准启用 · 运行器未就绪（不参与路由）');
  await expect(page.getByText('运行器未就绪（不参与路由）', { exact: true })).toBeVisible();

  // 3) 账号授权：待登录 → 已授权（P4 端点；待 PluginProviderAccounts 页面合入后改为真实按钮）
  const createdAccount = await adminFetch<{ account: { id: string; revision: number } }>(
    page, '/api/plugins/provider-accounts', 'POST',
    { tenant_id: 'tenant-a', channel_id: 'ch-plugin-1', provider: 'agent2api-wasm-atomcode' },
  );
  const accountId = createdAccount.account.id;
  await page.getByRole('button', { name: '刷新状态' }).click();
  const accountRow = page.getByTestId(`overview-account-${accountId}`);
  await expect(accountRow).toContainText('待登录');
  await expect(accountRow).toContainText('尚未完成登录，不能参与派发');
  await expect(accountRow.getByRole('link', { name: '前往插件账号 →' }))
    .toHaveAttribute('href', '/channels?tab=provider-accounts');

  await adminFetch(page, `/api/plugins/provider-accounts/${accountId}/login`, 'POST', {
    expected_revision: createdAccount.account.revision,
  });
  await page.getByRole('button', { name: '刷新状态' }).click();
  await expect(accountRow).toContainText('已授权');
  await expect(accountRow).toContainText('可参与新派发');

  // 3b) 真实预登记页面：读取已记录来源 → 保存预登记；并展开既有模型草稿
  await page.goto('/channels?tab=plugin-accounts');
  await expect(page.getByRole('heading', { name: '插件账号预登记' })).toBeVisible();
  await page.getByRole('button', { name: '读取已记录的来源' }).click();
  await page.getByRole('combobox', { name: '来源记录' }).selectOption('0');
  await page.getByRole('button', { name: '保存预登记' }).click();
  await expect(page.getByText('已预登记 · 未启用')).toBeVisible();
  expect(state.preAccounts).toHaveLength(1);
  const preId = state.preAccounts[0].id;
  const preRow = page.locator('li').filter({ hasText: preId });
  await preRow.getByRole('button', { name: '模型草稿' }).click();
  await expect(preRow.getByLabel('模型标识（每行一个）')).toHaveValue('');
  await preRow.getByRole('button', { name: '收起模型草稿' }).click();

  // 4) 签到 + 同步（P5/P6 端点；待对应页面合入后改为真实按钮）
  await adminFetch(page, `/api/plugins/checkins/accounts/${preId}/run`, 'POST', {});
  await adminFetch(page, `/api/plugins/accounts/pre-enrollments/${preId}/catalog/sync`, 'POST', {
    expected_account_revision: 1,
    expected_catalog_revision: 0,
    plugin_id: 'agent2api-wasm-atomcode',
    plugin_version: '0.1.0-beta.2',
    account_id: preId,
    outcome: { state: 'synced', model_ids: ['claude-3-5-sonnet'] },
  });
  await page.goto('/plugin-center');
  const modelRow = page.getByTestId(`overview-model-${preId}`);
  await expect(modelRow).toContainText('审核状态：草稿');
  await expect(modelRow).toContainText('同步状态：同步最新');
  await expect(modelRow).toContainText('模型未审核通过');
  await expect(modelRow).toContainText('未发布 · 不进入客户模型列表或路由');
  await expect(modelRow).toContainText('客户规则不可见');
  const checkinRow = page.getByTestId(`overview-checkin-${preId}`);
  await expect(checkinRow).toContainText('支持签到');
  await expect(checkinRow).toContainText('已确认签到成功');
  await expect(page.getByTestId('overview-routing'))
    .toContainText('客户 API（/v1/models）与网页当前没有已发布的插件模型；未发布模型不会出现。');

  // 5) 审核 + 发布：先审核别名绑定，再显式发布；未发布前客户不可见
  await adminFetch(page, `/api/plugins/accounts/pre-enrollments/${preId}/catalog`, 'PUT', {
    expected_account_revision: 1,
    expected_catalog_revision: 1,
    action: 'approve',
    model_ids: ['claude-3-5-sonnet'],
    aliases: [{ alias: 'claude-sonnet', model_id: 'claude-3-5-sonnet' }],
    account_id: preId,
  });
  await page.getByRole('button', { name: '刷新状态' }).click();
  await expect(modelRow).toContainText('审核状态：已审核');
  await expect(modelRow).toContainText('未发布 · 不进入客户模型列表或路由');
  await expect(page.getByTestId(`overview-preflight-${preId}-claude-3-5-sonnet`))
    .toContainText('尚未发布');
  await expect(page.getByTestId('overview-routing')).toContainText('可路由模型：0');

  await adminFetch(page, `/api/plugins/accounts/pre-enrollments/${preId}/catalog`, 'PUT', {
    expected_account_revision: 1,
    expected_catalog_revision: 2,
    action: 'publish',
  });
  await page.getByRole('button', { name: '刷新状态' }).click();
  await expect(modelRow).toContainText('已发布');
  await expect(modelRow).toContainText('客户规则可见');
  await expect(modelRow).toContainText('有模型可参与路由');
  await expect(page.getByTestId(`overview-preflight-${preId}-claude-3-5-sonnet`))
    .toContainText('可参与路由');
  await expect(page.getByTestId('overview-routing')).toContainText('可路由模型：1');
  await expect(page.getByTestId('overview-routing'))
    .toContainText('客户 API 与网页可见的插件模型：claude-sonnet');

  // 6) 撤销账号 → 路由排除；插件升级 → 回滚 → 停用；真实页面撤销预登记
  await adminFetch(page, `/api/plugins/provider-accounts/${accountId}/revoke`, 'POST', {
    expected_revision: state.accounts[0].revision,
  });
  await page.getByRole('button', { name: '刷新状态' }).click();
  await expect(accountRow).toContainText('已撤销');
  await expect(accountRow).toContainText('账号已撤销，不参与派发');
  await expect(page.getByTestId('overview-routing')).toContainText('可路由模型：0');
  await expect(page.getByTestId(`overview-route-${preId}-claude-3-5-sonnet`))
    .toContainText('账号已撤销');

  await adminFetch(page, '/api/plugins/installs/agent2api-wasm-atomcode/upgrade', 'POST', {
    expected_revision: state.installs[0].revision, version: '0.1.0-beta.3',
  });
  await adminFetch(page, '/api/plugins/installs/agent2api-wasm-atomcode/rollback', 'POST', {
    expected_revision: state.installs[0].revision, version: '0.1.0-beta.2',
  });
  await page.getByRole('button', { name: '刷新状态' }).click();
  await expect(page.getByTestId('overview-install-agent2api-wasm-atomcode'))
    .toContainText('活动版本 0.1.0-beta.2');
  await expect(page.getByTestId('overview-install-state-agent2api-wasm-atomcode'))
    .toHaveText('已批准启用 · 运行器未就绪（不参与路由）');

  await adminFetch(page, '/api/plugins/installs/agent2api-wasm-atomcode/disable', 'POST', {
    expected_revision: state.installs[0].revision,
  });
  await page.getByRole('button', { name: '刷新状态' }).click();
  await expect(page.getByTestId('overview-install-state-agent2api-wasm-atomcode')).toHaveText('已停用');

  await page.goto('/channels?tab=plugin-accounts');
  const revokeRow = page.locator('li').filter({ hasText: preId });
  await revokeRow.getByRole('button', { name: '撤销预登记' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '撤销预登记' }).click();
  await expect(page.getByText('预登记已撤销。')).toBeVisible();
  await expect(page.getByText('已撤销', { exact: true })).toBeVisible();
});
