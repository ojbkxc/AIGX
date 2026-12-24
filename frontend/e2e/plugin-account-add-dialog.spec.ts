import { expect, loginAsAdmin, test } from './fixtures';

const accountRoot = '/api/plugins/provider-accounts';
const sha = 'a'.repeat(64);

const codeartsLock = {
  id: 'agent2api-wasm-codearts', version: '0.1.0', target: 'wasm32-unknown-unknown',
  catalog_sha256: sha, archive_sha256: sha, archive_bytes: 1024,
};
const preEnroll = {
  id: '00000000-0000-4000-8000-000000000031',
  instance_id: '00000000-0000-4000-8000-000000000032',
  revision: 1, status: 'pre_enrolled', source_lock: codeartsLock, runtime_authorized: false,
};
const mysteryLock = { ...codeartsLock, id: 'agent2api-wasm-mystery', version: '0.3.0' };
const existingId = '00000000-0000-4000-8000-000000000011';
const existingAccount = {
  id: existingId, tenant_id: 'default', channel_id: 'codearts-cn', provider: 'agent2api-wasm-codearts',
  source_lock: codeartsLock, revision: 1, generation: 1, status: 'active',
  credential: { present: true, version: 1, updated_at_ms: 1, expires_at_ms: null },
  dispatch: {
    eligible: true, reason: 'eligible', tenant_id: 'default', account_id: existingId,
    channel_id: 'codearts-cn', provider: 'agent2api-wasm-codearts', generation: 1,
  },
  login_session: null, created_at_ms: 1, updated_at_ms: 2,
};
const createdId = '00000000-0000-4000-8000-000000000012';
const createdAccount = {
  id: createdId, tenant_id: 'tenant-x', channel_id: 'codearts-cn', provider: 'agent2api-wasm-codearts',
  pre_enroll_account_id: preEnroll.id,
  source_lock: codeartsLock, revision: 1, generation: 1, status: 'pending_login',
  credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null },
  dispatch: {
    eligible: false, reason: 'login_pending', tenant_id: 'tenant-x', account_id: createdId,
    channel_id: 'codearts-cn', provider: 'agent2api-wasm-codearts', generation: 1,
  },
  login_session: null, created_at_ms: 2, updated_at_ms: 2,
};

test('add-account wizard shows provider icons, friendly label, header mark and keeps pre-enrollment when tenant changes', async ({ page }) => {
  await loginAsAdmin(page);
  const writes: Array<Record<string, unknown>> = [];
  await page.route(/\/api\/plugins\/provider-accounts(?:\/.*)?(?:\?.*)?$/, route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && path === accountRoot) {
      return route.fulfill({ json: { success: true, data: { accounts: [existingAccount] } } });
    }
    if (request.method() === 'GET' && path === `${accountRoot}/create-options`) {
      return route.fulfill({ json: { success: true, data: { providers: [
        {
          provider: 'agent2api-wasm-codearts', label: 'CodeArts', version: '0.1.0', family: 'agent',
          runtime_authorized: false, source_locks: [codeartsLock], pre_enrollments: [preEnroll],
        },
        {
          provider: 'agent2api-wasm-kiro', label: '', version: '0.2.0', family: 'agent',
          runtime_authorized: false, source_locks: [], pre_enrollments: [],
        },
        {
          provider: 'agent2api-wasm-mystery', label: '   ', version: '0.3.0', family: 'agent',
          runtime_authorized: false, source_locks: [mysteryLock], pre_enrollments: [],
        },
      ] } } });
    }
    if (request.method() === 'POST' && path === accountRoot) {
      writes.push((request.postDataJSON() ?? {}) as Record<string, unknown>);
      return route.fulfill({ json: { success: true, data: { account: createdAccount } } });
    }
    return route.fulfill({ status: 404, json: { success: false } });
  });

  await page.goto('/channels?tab=provider-accounts');
  // 账号页分组带：provider 图标 + 原文 provider 文本（不破坏现有文本断言）
  const band = page.getByRole('button', { name: '折叠 agent2api-wasm-codearts' });
  await expect(band).toBeVisible();
  await expect(band.locator('.pa-band-logo img')).toHaveAttribute('src', '/providers/codearts.png');
  await expect(band).toContainText('agent2api-wasm-codearts');

  await page.getByRole('button', { name: '添加账号', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();

  // 第 1 步卡片：图标/首字母 + label 主标题 + provider id/版本 + 账号数 meta + ›
  const codearts = dialog.getByRole('button', { name: /CodeArts/ });
  await expect(codearts).toBeVisible();
  await expect(codearts.locator('.pa-card-logo img')).toHaveAttribute('src', '/providers/codearts.png');
  await expect(codearts.locator('.pa-card-name')).toHaveText('CodeArts');
  await expect(codearts.locator('.pa-card-sub')).toContainText('agent2api-wasm-codearts · 0.1.0');
  await expect(codearts.locator('.pa-card-meta')).toContainText('1 个账号');
  await expect(codearts.locator('.pa-card-go')).toHaveText('›');
  const kiro = dialog.getByRole('button', { name: /agent2api-wasm-kiro/ });
  await expect(kiro).toBeDisabled();
  await expect(kiro.locator('.pa-card-name')).toHaveText('agent2api-wasm-kiro');
  await expect(kiro.locator('.pa-card-logo img')).toHaveAttribute('src', '/providers/kiro.svg');
  await expect(kiro.locator('.pa-card-meta')).toContainText('还没有账号');
  await expect(kiro.locator('.pa-card-meta')).toContainText('无已记录的原包来源');
  // 空/纯空白 label 回退 provider id + 首字母徽章；搜索能按 provider id 命中
  const mystery = dialog.getByRole('button', { name: /agent2api-wasm-mystery/ });
  await expect(mystery.locator('.pa-card-name')).toHaveText('agent2api-wasm-mystery');
  await expect(mystery.locator('.pa-card-logo')).toHaveText('A');
  const search = dialog.getByLabel('搜索提供商');
  await search.fill('mystery');
  await expect(dialog.getByRole('button', { name: /CodeArts/ })).toHaveCount(0);
  await expect(mystery).toBeVisible();
  await search.fill('');
  // 232px 卡片网格在窄屏也不横向溢出
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // 第 2 步：ProviderMark + 「添加 {name} 账号」标题（空 label 回退 provider id）
  await mystery.click();
  const mysteryHeading = dialog.getByRole('heading', { name: '添加 agent2api-wasm-mystery 账号' });
  await expect(mysteryHeading).toBeVisible();
  await expect(mysteryHeading.locator('.pa-head-mark')).toHaveText('A');
  await dialog.getByRole('button', { name: '更换提供商', exact: true }).click();

  await codearts.click();
  const heading = dialog.getByRole('heading', { name: '添加 CodeArts 账号' });
  await expect(heading).toBeVisible();
  await expect(heading.locator('.pa-head-mark img')).toHaveAttribute('src', '/providers/codearts.png');

  // 选预登记后修改租户：不得静默清空已选预登记
  const preSelect = dialog.getByLabel('模型目录预登记（可选）');
  await dialog.getByRole('tab', { name: '模型目录' }).click();
  await preSelect.selectOption(preEnroll.id);
  await dialog.getByRole('tab', { name: '基本设置' }).click();
  await dialog.getByLabel('租户标识（可选）').fill('tenant-x');
  await expect(preSelect).toHaveValue(preEnroll.id);

  await dialog.getByRole('button', { name: '创建账号', exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toMatchObject({
    provider: 'agent2api-wasm-codearts',
    source_lock: codeartsLock,
    pre_enroll_account_id: preEnroll.id,
    expected_pre_enroll_revision: 1,
    tenant_id: 'tenant-x',
  });
  await expect(page.getByText('账号已创建，尚未完成授权登录。')).toBeVisible();
});

test('native API preset navigation opens a prefilled draft without submitting', async ({ page }) => {
  await loginAsAdmin(page);
  let writes = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/channels') writes += 1;
  });
  await page.goto('/channels?tab=providers&intent=choose-template&preset=openai');
  const dialog = page.getByRole('dialog', { name: '添加供应商' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('名称 *', { exact: true })).toHaveValue('OpenAI');
  await expect(dialog.getByLabel('Base URL', { exact: true })).toHaveValue('https://api.openai.com/v1');
  await expect(dialog.getByLabel('供应商类型')).toHaveValue('openai_compatible');
  expect(writes).toBe(0);
});
