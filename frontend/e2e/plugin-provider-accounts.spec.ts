import { expect, loginAsAdmin, test } from './fixtures';

const root = '/api/plugins/provider-accounts';
const accountId = '00000000-0000-4000-8000-000000000011';
const sessionId = '00000000-0000-4000-8000-000000000021';

/**
 * 自动刷新默认开启时，页面挂载即 GET `/usage/snapshot`（只读持久化回执）和
 * GET 单个账号。桩若只允许 POST 会把这两类读请求误判为写请求。返回非 null 表示
 * 已应答，桩应立即 return。
 */
function fulfillReadOnly(
  route: import('@playwright/test').Route,
  path: string,
  current: Record<string, unknown>,
): boolean {
  const request = route.request();
  if (request.method() !== 'GET') return false;
  if (path === `${root}/provider-groups`) {
    void route.fulfill({ json: { success: true, data: { groups: [], assignments: {} } } });
    return true;
  }
  if (path === `${root}/usage/snapshot`) {
    void route.fulfill({ json: { success: true, data: { at: null, results: [] } } });
    return true;
  }
  if (path === `${root}/${accountId}`) {
    void route.fulfill({ json: { success: true, data: { account: current } } });
    return true;
  }
  return false;
}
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
  const calls: string[] = [];
  await page.route(/\/api\/plugins\/provider-accounts(?:\/.*)?$/, async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && path === root) {
      return route.fulfill({ json: { success: true, data: { accounts: [current] } } });
    }
    // 账号页首屏并发读取：连接数 / 用量快照 / 自定义分组（新接口，按真实契约应答）。
    if (request.method() === 'GET' && path === `${root}/connections`) {
      return route.fulfill({ json: { success: true, data: { connections: [] } } });
    }
    if (request.method() === 'GET' && path === `${root}/usage/snapshot`) {
      return route.fulfill({ json: { success: true, data: { at: null, results: [] } } });
    }
    if (request.method() === 'GET' && path === `${root}/groups`) {
      return route.fulfill({ json: { success: true, data: { groups: [] } } });
    }
    if (request.method() === 'GET' && path === `${root}/${accountId}/login-methods`) {
      expect(request.postData()).toBeNull();
      calls.push('GET ' + path);
      return route.fulfill({ json: { success: true, data: {
        methods: [{ method_index: 0, kind: 'oauth', label: 'Fixture OAuth' }],
      } } });
    }
    if (fulfillReadOnly(route, path, current)) return;
    expect(request.method()).toBe('POST');
    calls.push('POST ' + path);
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
  expect(calls).toEqual([]);
  await page.locator('.pa-row-actions').getByRole('button', { name: '更多操作' }).click();
  await page.getByRole('menuitem', { name: '登录', exact: true }).click();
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
  await expect(page.locator(`.pa-row[data-account-id="${accountId}"]`).getByText('已授权')).toBeVisible();
  await page.locator(`.pa-row[data-account-id="${accountId}"]`).getByRole('button', { name: /更多操作|More actions/ }).click();
  await page.getByRole('menuitem', { name: '续期', exact: true }).click();
  await expect(page.getByText('账号授权已续期，服务端凭据版本已更新。')).toBeVisible();
  expect(writes).toEqual([
    { path: `${root}/${accountId}/login`, body: { expected_revision: 1, method_index: 0, locale: 'zh-CN' } },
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
  expect(calls).toEqual([
    `GET ${root}/${accountId}/login-methods`,
    ...writes.map(({ path }) => 'POST ' + path),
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
  const calls: string[] = [];
  await page.route(/\/api\/plugins\/provider-accounts(?:\/.*)?$/, async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && path === root) {
      return route.fulfill({ json: { success: true, data: { accounts: [current] } } });
    }
    // 账号页首屏并发读取：连接数 / 用量快照 / 自定义分组（新接口，按真实契约应答）。
    if (request.method() === 'GET' && path === `${root}/connections`) {
      return route.fulfill({ json: { success: true, data: { connections: [] } } });
    }
    if (request.method() === 'GET' && path === `${root}/usage/snapshot`) {
      return route.fulfill({ json: { success: true, data: { at: null, results: [] } } });
    }
    if (request.method() === 'GET' && path === `${root}/groups`) {
      return route.fulfill({ json: { success: true, data: { groups: [] } } });
    }
    if (request.method() === 'GET' && path === `${root}/${accountId}/login-methods`) {
      expect(request.postData()).toBeNull();
      calls.push('GET ' + path);
      return route.fulfill({ json: { success: true, data: {
        methods: [{ method_index: 0, kind: 'oauth', label: 'Fixture OAuth' }],
      } } });
    }
    if (fulfillReadOnly(route, path, current)) return;
    expect(request.method()).toBe('POST');
    calls.push('POST ' + path);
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
  expect(calls).toEqual([]);
  await page.getByRole('region', { name: '登录提示' }).getByRole('button', { name: '取消登录', exact: true }).click();
  await expect(page.getByText('登录会话已取消。')).toBeVisible();
  // A fresh page must not reopen the old challenge, replay its poll or claim authorization.
  // This is a browser contract check; the isolated Rust registry tests fence a late callback.
  await page.reload();
  const cancelledRow = page.locator(`.pa-row[data-account-id="${accountId}"]`);
  await expect(cancelledRow.getByText('待登录', { exact: true })).toBeVisible();
  await expect(cancelledRow.getByText('已授权', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Open the upstream page manually.')).toHaveCount(0);
  expect(calls).toEqual([`POST ${root}/${accountId}/sessions/${sessionId}/cancel`]);
  await expect(page.getByRole('button', { name: '提交', exact: true })).toHaveCount(0);
  await page.locator('.pa-row-actions').getByRole('button', { name: '更多操作' }).click();
  await page.getByRole('menuitem', { name: '登录', exact: true }).click();
  const start = page.getByRole('button', { name: '开始登录', exact: true });
  await expect(start).toBeVisible();
  expect(writes).toHaveLength(1);
  await start.click();
  // 该提示同时进页内 notice 与 toast（双通道反馈）：断言收敛到页内 notice，避免 strict mode 命中两个元素。
  await expect(page.locator('.pa-notice').filter({ hasText: '运行器尚未就绪，无法完成该操作。' })).toBeVisible();
  await expect(page.locator(`.pa-row[data-account-id="${accountId}"]`).getByText('待登录')).toBeVisible();
  expect(writes).toEqual([
    { path: `${root}/${accountId}/sessions/${sessionId}/cancel`, body: { expected_revision: 1 } },
    { path: `${root}/${accountId}/login`, body: { expected_revision: 1, method_index: 0, locale: 'zh-CN' } },
  ]);
  expect(calls).toEqual([
    `POST ${root}/${accountId}/sessions/${sessionId}/cancel`,
    `GET ${root}/${accountId}/login-methods`,
    `POST ${root}/${accountId}/login`,
  ]);
});

test('account cards show unlinked state and link a catalog from the row action', async ({ page }) => {
  await loginAsAdmin(page);
  const catalogId = '00000000-0000-4000-8000-000000000031';
  const linkedAccountId = '00000000-0000-4000-8000-000000000032';
  const linkedAccount = {
    ...activeAccount, id: linkedAccountId, status: 'active', pre_enroll_account_id: catalogId,
    dispatch: { ...activeAccount.dispatch, account_id: linkedAccountId, eligible: true, reason: 'eligible' },
  };
  let linked: Record<string, unknown> = baseAccount;
  const catalogRequests: string[] = [];
  await page.route(/\/api\/plugins\/provider-accounts(?:\/.*)?$/, route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && path === root) {
      return route.fulfill({ json: { success: true, data: { accounts: [linked, linkedAccount] } } });
    }
    if (request.method() === 'POST' && path === `${root}/${accountId}/catalog/link`) {
      linked = {
        ...baseAccount,
        revision: baseAccount.revision + 1,
        pre_enroll_account_id: catalogId,
        updated_at_ms: (baseAccount.updated_at_ms ?? 0) + 1,
      };
      return route.fulfill({ json: { success: true, data: { account: linked } } });
    }
    if (fulfillReadOnly(route, path, linked)) return;
    return route.fulfill({ status: 500, json: { success: false } });
  });
  await page.route('**/api/plugins/accounts/pre-enrollments/*/catalog', route => {
    catalogRequests.push(new URL(route.request().url()).pathname);
    return route.fulfill({ status: 500, json: { success: false } });
  });

  await page.goto('/channels?tab=provider-accounts');
  const unlinkedRow = page.locator(`.pa-row[data-account-id="${accountId}"]`);
  await expect(unlinkedRow.getByText('未关联')).toBeVisible();
  // 新页不做目录摘要的预读：首屏只读列表本身。
  expect(catalogRequests).toEqual([]);
  // 新页：目录关联入口在「设置」弹窗内（表格操作列只保留登录/设置/详情/撤销）。
  await unlinkedRow.getByRole('button', { name: '设置', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: /账号设置/ })).toBeVisible();
  await dialog.getByRole('tab', { name: '提供商', exact: true }).click();
  await dialog.getByRole('button', { name: '创建并关联模型目录' }).click();
  const confirm = page.getByRole('dialog').filter({ hasText: '为此账号创建新的私有模型目录' });
  await confirm.getByRole('button', { name: '创建并关联模型目录' }).click();
  await expect(page.getByText('已关联新的私有模型目录，未发布模型。')).toBeVisible();

  const linkedRow = page.locator(`.pa-row[data-account-id="${linkedAccountId}"]`);
  await expect(linkedRow.getByRole('link', { name: '查看审核模型' })).toHaveAttribute(
    'href', `/model-manage?tab=review&registry_account=${linkedAccountId}&tenant=tenant-a&provider=provider-a&generation=2&catalog_account=${catalogId}`);
  expect(catalogRequests).toEqual([]);
});

test('opens persisted account usage history on demand and rejects a changed identity', async ({ page }) => {
  await loginAsAdmin(page);
  const historyPath = root + '/' + accountId + '/usage/history';
  const identity = { account_id: accountId, tenant_id: activeAccount.tenant_id,
    provider: activeAccount.provider, generation: activeAccount.generation };
  const observed = Date.now() - 60_000;
  let historyReads = 0;
  const writes: string[] = [];
  await page.route(/\/api\/plugins\/provider-accounts(?:\/.*)?(?:\?.*)?$/, async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET') {
      writes.push(request.method() + ' ' + path);
      return route.fulfill({ status: 405, json: { success: false } });
    }
    const ok = (data: unknown) => route.fulfill({ json: { success: true, data } });
    if (path === root) return ok({ accounts: [activeAccount] });
    if (path === root + '/connections') return ok({ connections: [] });
    if (path === root + '/groups') return ok({ groups: [] });
    if (path === root + '/provider-groups') return ok({ groups: [], assignments: {} });
    if (path === root + '/usage/snapshot') return ok({ at: null, results: [] });
    if (path === root + '/' + accountId) return ok({ account: activeAccount });
    if (path === historyPath) {
      historyReads++;
      expect(request.postData()).toBeNull();
      const scope = historyReads === 2 ? { ...identity, generation: identity.generation + 1 } : identity;
      return ok({ ...scope, retention_days: 14, records: [{ ...scope, checked_at_ms: observed,
        started_at_ms: observed - 1000, resets_at_ms: observed + 3600_000, used: 0, unit: 'points' }] });
    }
    return route.fulfill({ status: 404, json: { success: false } });
  });

  await page.goto('/channels?tab=provider-accounts');
  const row = page.locator(`[data-account-id="${accountId}"]`);
  await row.getByRole('button', { name: '设置', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('tab', { name: '用量窗口', exact: true }).click();
  const panel = dialog.getByRole('region', { name: '用量历史' });
  await expect(panel).toBeVisible();
  expect(historyReads).toBe(0);
  const read = panel.getByRole('button', { name: '读取用量历史' });
  await read.click();
  await expect(panel.getByText('0 points')).toBeVisible();
  await expect(panel.locator('time').first()).toHaveAttribute('datetime', new Date(observed).toISOString());
  expect(historyReads).toBe(1);
  await read.click();
  await expect(panel.getByRole('alert')).toContainText('账号已变化');
  await expect(panel.getByText('0 points')).toHaveCount(0);
  expect(historyReads).toBe(2);
  expect(writes).toEqual([]);
});
