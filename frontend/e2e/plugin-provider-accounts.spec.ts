import { expect, loginAsAdmin, test } from './fixtures';

const root = '/api/plugins/provider-accounts';
const accountId = '00000000-0000-4000-8000-000000000011';
const sessionId = '00000000-0000-4000-8000-000000000021';
const source = {
  id: 'fixture-plugin', version: '1.0.0', target: 'wasm32-unknown-unknown',
  catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 123,
};
const baseAccount = {
  id: accountId, tenant_id: 'tenant-a', channel_id: 'plugin-channel', provider: 'provider-a',
  source_lock: source, revision: 1, generation: 1, status: 'pending_login',
  credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null },
  dispatch: {
    eligible: false, reason: 'login_pending', tenant_id: 'tenant-a', account_id: accountId,
    channel_id: 'plugin-channel', provider: 'provider-a', generation: 1,
  },
  login_session: null,
  created_at_ms: 1000, updated_at_ms: 1000,
};
const sessionBase = {
  id: sessionId, kind: 'login', phase: 'pending', expected_revision: 1, expected_generation: 1,
  created_at_ms: 1100, expires_at_ms: 61100, failure_code: null,
};
const formSession = {
  ...sessionBase,
  challenge: {
    kind: 'form',
    instructions: 'Enter one-time code <b>manually</b><script>window.__pluginChallenge=1</script>',
    fields: [{ name: 'otp', label: 'One-time code', secret: true, required: true }],
  },
};
const callbackSession = {
  ...sessionBase,
  challenge: {
    kind: 'awaiting_callback',
    instructions: 'Approve the device manually, then check again',
  },
};
const activeAccount = {
  ...baseAccount,
  revision: 2, generation: 2, status: 'active',
  credential: { present: true, version: 2, updated_at_ms: 1200, expires_at_ms: null },
  dispatch: {
    eligible: true, reason: 'eligible', tenant_id: 'tenant-a', account_id: accountId,
    channel_id: 'plugin-channel', provider: 'provider-a', generation: 2,
  },
};

test('runs server-side plugin login form, poll, renewal and authorized state', async ({ page }) => {
  await loginAsAdmin(page);
  let current: Record<string, unknown> = baseAccount;
  const writes: Array<{ path: string; body: unknown }> = [];
  await page.route(/\/api\/plugins\/provider-accounts(?:\/.*)?$/, async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && path === root) {
      return route.fulfill({ json: { success: true, data: { accounts: [current] } } });
    }
    if (request.method() === 'GET' && path === `${root}/${accountId}/login-methods`) {
      return route.fulfill({ json: { success: true, data: {
        methods: [{ method_index: 0, kind: 'oauth', label: 'Fixture OAuth' }],
      } } });
    }
    const body = request.postDataJSON();
    writes.push({ path, body });
    if (request.method() === 'POST' && path === `${root}/${accountId}/login`) {
      current = { ...baseAccount, login_session: formSession };
      return route.fulfill({
        json: { success: true, data: { outcome: 'challenge', session: formSession } },
      });
    }
    if (request.method() === 'POST' && path === `${root}/${accountId}/sessions/${sessionId}/step`) {
      if (body.action === 'submit') {
        current = { ...baseAccount, login_session: callbackSession };
        return route.fulfill({
          json: { success: true, data: { outcome: 'challenge', session: callbackSession } },
        });
      }
      current = activeAccount;
      return route.fulfill({
        json: { success: true, data: { outcome: 'authorized', account: activeAccount } },
      });
    }
    if (request.method() === 'POST' && path === `${root}/${accountId}/renew`) {
      const renewed = {
        ...activeAccount, revision: 3, generation: 3,
        credential: { present: true, version: 3, updated_at_ms: 1300, expires_at_ms: null },
        dispatch: { ...activeAccount.dispatch, generation: 3 },
      };
      current = renewed;
      return route.fulfill({ json: { success: true, data: { account: renewed } } });
    }
    return route.fulfill({ status: 500, json: { success: false } });
  });

  await page.goto('/channels?tab=provider-accounts');
  await expect(page.getByText(accountId)).toBeVisible();
  await page.getByRole('button', { name: '授权登录' }).click();
  const start = page.getByRole('button', { name: '开始登录', exact: true });
  await expect(start).toBeVisible();
  expect(writes).toHaveLength(0);
  await start.click();
  await expect(page.getByText('已开始授权登录，请按页面提示手动操作。')).toBeVisible();
  await expect(page.getByText('Enter one-time code <b>manually</b><script>window.__pluginChallenge=1</script>')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as Record<string, unknown>).__pluginChallenge)).toBeUndefined();
  const otp = page.getByLabel(/One-time code/);
  await expect(otp).toHaveAttribute('type', 'password');
  await otp.fill('123456');
  await page.getByRole('button', { name: '提交', exact: true }).click();
  await expect(page.getByText('已提交，请按新的纯文本提示继续操作。')).toBeVisible();
  await expect(page.getByText('Approve the device manually, then check again')).toBeVisible();
  await page.getByRole('button', { name: '继续检查', exact: true }).click();
  await expect(page.getByText('授权登录已完成，服务端凭据已保存。')).toBeVisible();
  await expect(page.getByTestId('plugin-provider-account-results').getByText('已授权')).toBeVisible();
  await page.getByRole('button', { name: '续期', exact: true }).click();
  await expect(page.getByText('账号授权已续期，服务端凭据版本已更新。')).toBeVisible();
  expect(writes).toEqual([
    { path: `${root}/${accountId}/login`, body: { expected_revision: 1, method_index: 0 } },
    {
      path: `${root}/${accountId}/sessions/${sessionId}/step`,
      body: { expected_revision: 1, action: 'submit', form_values: { otp: '123456' } },
    },
    {
      path: `${root}/${accountId}/sessions/${sessionId}/step`,
      body: { expected_revision: 1, action: 'poll', form_values: {} },
    },
    { path: `${root}/${accountId}/renew`, body: { expected_revision: 2 } },
  ]);
  expect(await page.content()).not.toContain('driver-context');
});

test('cancels a login session and reports the unavailable runner blocker honestly', async ({ page }) => {
  await loginAsAdmin(page);
  let current: Record<string, unknown> = {
    ...baseAccount,
    login_session: {
      ...sessionBase,
      challenge: { kind: 'awaiting_authorization', instructions: 'Open the upstream page manually.' },
    },
  };
  const writes: Array<{ path: string; body: unknown }> = [];
  await page.route(/\/api\/plugins\/provider-accounts(?:\/.*)?$/, async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && path === root) {
      return route.fulfill({ json: { success: true, data: { accounts: [current] } } });
    }
    if (request.method() === 'GET' && path === `${root}/${accountId}/login-methods`) {
      return route.fulfill({ json: { success: true, data: {
        methods: [{ method_index: 0, kind: 'oauth', label: 'Fixture OAuth' }],
      } } });
    }
    const body = request.postDataJSON();
    writes.push({ path, body });
    if (request.method() === 'POST' && path === `${root}/${accountId}/sessions/${sessionId}/cancel`) {
      current = baseAccount;
      return route.fulfill({
        json: {
          success: true,
          data: {
            session: {
              ...sessionBase, phase: 'cancelled',
              challenge: { kind: 'awaiting_authorization', instructions: 'Open the upstream page manually.' },
            },
          },
        },
      });
    }
    if (request.method() === 'POST' && path === `${root}/${accountId}/login`) {
      return route.fulfill({
        status: 409,
        json: { success: false, error: 'Plugin authorization runner is unavailable', blockers: ['runner_unavailable'] },
      });
    }
    return route.fulfill({ status: 500, json: { success: false } });
  });

  await page.goto('/channels?tab=provider-accounts');
  await expect(page.getByText('Open the upstream page manually.')).toBeVisible();
  await page.getByRole('button', { name: '取消登录', exact: true }).click();
  await expect(page.getByText('登录会话已取消。')).toBeVisible();
  await expect(page.getByRole('button', { name: '提交', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '授权登录', exact: true }).click();
  const start = page.getByRole('button', { name: '开始登录', exact: true });
  await expect(start).toBeVisible();
  expect(writes).toHaveLength(1);
  await start.click();
  await expect(page.getByText('运行器尚未就绪，无法开始授权登录。')).toBeVisible();
  await expect(page.getByTestId('plugin-provider-account-results').getByText('待登录')).toBeVisible();
  expect(writes).toEqual([
    { path: `${root}/${accountId}/sessions/${sessionId}/cancel`, body: { expected_revision: 1 } },
    { path: `${root}/${accountId}/login`, body: { expected_revision: 1, method_index: 0 } },
  ]);
});

test('account cards show unlinked state and load catalog summaries on demand', async ({ page }) => {
  await loginAsAdmin(page);
  const catalogId = '00000000-0000-4000-8000-000000000031';
  const linkedAccountId = '00000000-0000-4000-8000-000000000032';
  const linkedAccount = {
    ...activeAccount, id: linkedAccountId, pre_enroll_account_id: catalogId,
    dispatch: { ...activeAccount.dispatch, account_id: linkedAccountId },
  };
  const catalogPath = `/api/plugins/accounts/pre-enrollments/${catalogId}/catalog`;
  let catalogRequests = 0;
  let mode: 'published' | 'empty' | 'conflict' = 'published';
  await page.route(/\/api\/plugins\/provider-accounts(?:\/.*)?$/, route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && path === root) {
      return route.fulfill({ json: { success: true, data: { accounts: [baseAccount, linkedAccount] } } });
    }
    return route.fulfill({ status: 500, json: { success: false } });
  });
  await page.route(`**${catalogPath}`, route => {
    catalogRequests += 1;
    if (mode === 'conflict') return route.fulfill({ status: 409, json: { success: false, error: 'secret-conflict' } });
    if (mode === 'empty') {
      return route.fulfill({ json: { success: true, data: { catalog: {
        account_id: catalogId, catalog_revision: 0, model_ids: [], state: 'not_staged',
        approved_model_ids: [], approved_aliases: [], published: false, customer_visible: false,
        route_eligible: false, published_models: [], publication_blockers: ['not_staged'],
      } } } });
    }
    return route.fulfill({ json: { success: true, data: { catalog: {
      account_id: catalogId, catalog_revision: 3, model_ids: ['m1', 'm2'], state: 'approved',
      approved_model_ids: ['m1'], approved_aliases: [{ alias: 'pub1', model_id: 'm1' }],
      published: true, customer_visible: true, route_eligible: true,
      published_models: [{ public_model: 'pub1', model_id: 'm1', account_id: catalogId }],
      publication_blockers: [],
    } } } });
  });
  await page.goto('/channels?tab=provider-accounts');
  await expect(page.getByText('未关联预登记账号，无模型目录')).toBeVisible();
  expect(catalogRequests).toBe(0);
  await page.getByRole('button', { name: '读取模型目录摘要' }).click();
  expect(catalogRequests).toBe(1);
  const linkedRow = page.locator('li').filter({ hasText: linkedAccountId });
  await expect(linkedRow.getByText('已审核', { exact: true })).toBeVisible();
  await expect(linkedRow.locator('.plugin-provider-catalog-summary dl')).toContainText('公开别名：1');
  await expect(linkedRow.getByRole('link', { name: 'pub1', exact: true })).toHaveAttribute(
    'href', `/routing?tab=plugins&model=pub1&fromCatalog=${catalogId}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(linkedRow.getByRole('button', { name: '刷新目录摘要' })).toBeVisible();
  mode = 'empty';
  await linkedRow.getByRole('button', { name: '刷新目录摘要' }).click();
  await expect(linkedRow.getByText('尚未暂存模型草稿。')).toBeVisible();
  await expect(linkedRow.getByText('尚未暂存', { exact: true })).toBeVisible();
  mode = 'conflict';
  await linkedRow.getByRole('button', { name: '刷新目录摘要' }).click();
  await expect(linkedRow.getByText('预登记账号已撤销或状态已变化，无法读取模型目录。')).toBeVisible();
  expect(await page.content()).not.toContain('secret-conflict');
});
