import { expect, loginAsAdmin, loginAsUser, test } from './fixtures';

test('customer dashboard shows self-service, fetches the selected Key only on click, and keeps the plaintext out of the page', async ({ page }) => {
  await loginAsUser(page);
  const secret = 'sk-synthetic-dashboard-browser-fixture';
  const requests: string[] = [];
  const id = 'personal-fixture';
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { (window as Window & { clipboardFixture?: string }).clipboardFixture = text; } },
    });
  });
  page.on('request', (request) => { requests.push(new URL(request.url()).pathname); });
  await page.route('**/api/users/me', (route) => route.fulfill({
    json: { success: true, data: { id, role: 'user', remaining: 5835, quota: 6000, used_quota: 50, aff_code: 'DEMO', aff_count: 2 } },
  }));
  await page.route('**/api/dashboard/report/overview?*', (route) => route.fulfill({
    json: { success: true, data: { total_requests: 13, total_cost: 160, input_tokens: 1000, output_tokens: 420 } },
  }));
  const now = Math.floor(Date.now() / 1000);
  await page.route('**/api/subscription/self', (route) => route.fulfill({
    json: { success: true, data: [
      { id: 'subscription', user_id: id, plan_name: '我的月度套餐', status: 'active',
        amount_total: 2600, amount_used: 234, start_time: now - 600, end_time: now + 3600, next_reset_time: 0 },
      { id: 'foreign-subscription', user_id: 'other', plan_name: '不应出现的订阅', status: 'active',
        amount_total: 9000, amount_used: 0, start_time: now - 600, end_time: now + 3600, next_reset_time: 0 },
    ] },
  }));
  await page.route('**/api/dashboard/report/models?*', (route) => route.fulfill({
    json: { success: true, data: [{ model: 'fixture-model', count: 11 }] },
  }));
  await page.route('**/api/user/referral-cashback', (route) => route.fulfill({
    json: { success: true, data: { rate_percent: 5 } },
  }));
  await page.route('**/api/tokens', (route) => route.fulfill({
    json: { success: true, data: [
      { id: 'key-a', name: '我的客户端', user_id: id, status: 'active', is_active: true, key: 'sk-a1234...' },
      { id: 'key-b', name: '我的测试', user_id: id, status: 'active', is_active: true, key: 'sk-b4321...' },
      { id: 'foreign', name: '不应出现的密钥', user_id: 'other', status: 'active', is_active: true, key: 'sk-x0000...' },
    ] },
  }));
  await page.route('**/api/tokens/key-b/key', (route) => route.fulfill({
    json: { success: true, data: { id: 'key-b', plain_key: secret } },
  }));
  await page.goto('/');
  const dashboard = page.locator('.customer-home');
  const workflow = dashboard.getByRole('navigation', { name: '接入与用量' });
  await expect(workflow.getByRole('link', { name: '快速接入' })).toHaveAttribute('href', '/keys');
  await expect(workflow.getByRole('link', { name: '模型价格' })).toHaveAttribute('href', '/pricing');
  await expect(workflow.getByRole('link', { name: '用量日志' })).toHaveAttribute('href', '/logs');
  await expect(dashboard.getByText('5,835')).toBeVisible();
  await expect(dashboard.getByRole('heading', { name: '我的用量' })).toBeVisible();
  await expect(dashboard.getByRole('tab', { name: '今日' })).toHaveAttribute('aria-selected', 'true');
  const allLogs = dashboard.getByRole('region', { name: '我的用量' }).getByRole('link', { name: '查看全部用量日志' });
  await expect(allLogs).toBeVisible();
  await expect(allLogs).toHaveAttribute('href', '/logs?range=all');
  const plans = dashboard.getByRole('region', { name: '我的订阅' });
  await expect(plans).toContainText('我的月度套餐');
  await expect(plans).toContainText('2,366 额度');
  await expect(plans).not.toContainText('不应出现的订阅');
  expect(requests).not.toContain('/api/dashboard/report/models');
  await dashboard.getByText('查看常用模型', { exact: true }).click();
  await expect(dashboard.getByText('fixture-model', { exact: true })).toBeVisible();
  await dashboard.getByRole('button', { name: '复制 API 地址' }).click();
  const copiedBase = await page.evaluate(() => (window as Window & { clipboardFixture?: string }).clipboardFixture);
  expect(copiedBase).toBe(new URL('/v1', page.url()).href);
  const invitation = dashboard.getByRole('region', { name: '邀请好友' });
  await expect(invitation).toContainText('符合条件的充值返现 5%');
  await expect(invitation.getByLabel('你的邀请链接')).toHaveValue(/\/register\?aff=DEMO$/);
  expect(requests.filter((path) => /\/api\/aff$|\/key$|channel_health|scheduled-tasks|realtime/.test(path))).toEqual([]);
  const copy = dashboard.getByRole('button', { name: '复制密钥' });
  await expect(copy).toBeDisabled();
  await dashboard.getByLabel('选择要复制的密钥').selectOption('key-b');
  await expect(dashboard.getByText('不应出现的密钥')).toHaveCount(0);
  await copy.click();
  await expect(dashboard.getByText('密钥已复制，请妥善保管。')).toBeVisible();
  expect(await page.evaluate(() => (window as Window & { clipboardFixture?: string }).clipboardFixture)).toBe(secret);
  expect(requests.filter((path) => path.endsWith('/key'))).toEqual(['/api/tokens/key-b/key']);
  await expect(page.locator('body')).not.toContainText(secret);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  await workflow.getByRole('link', { name: '快速接入' }).click();
  await expect(page).toHaveURL(/\/keys$/);
  await expect(page.getByRole('region', { name: '快速接入' }).getByText('查看 curl 示例')).toBeVisible();
  await page.goto('/wallet?tab=subscriptions');
  const packList = page.getByRole('table', { name: '当前套餐额度包' });
  const pack = packList.getByRole('row').filter({ hasText: '我的月度套餐' });
  await expect(pack).toBeVisible();
  await expect(pack.getByText('2,366 额度', { exact: true })).toBeVisible();
  await expect(pack).toContainText('已用（含预占）：234 额度');
  await expect(packList).not.toContainText('不应出现的订阅');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});

test('administrator keeps the system dashboard and no customer invitation or copying shortcut', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/');
  const actions = page.getByRole('navigation', { name: '快捷操作' });
  await expect(actions.getByRole('link', { name: '查看失败日志' })).toHaveAttribute('href', '/logs?status=error');
  const models = actions.locator('a[href="/model-manage"]');
  await expect(models).toBeHidden();
  await actions.locator('summary').click();
  await expect(models).toBeVisible();
  expect(await actions.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await expect(page.locator('.report-overview .stat-card')).toHaveCount(6);
  await expect(page.locator('.customer-home')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '邀请好友' })).toHaveCount(0);
});

test('dashboard and wallet show the same exact available balance without mixing in plan quota', async ({ page }) => {
  await loginAsUser(page);
  await page.route('**/api/users/me', async (route) => {
    const original = await route.fetch();
    const body = await original.json();
    await route.fulfill({ response: original, json: { ...body, data: {
      ...body.data, id: 'wallet-fixture', remaining: 9_007_199_254_740_992,
      wallet_balance: { available_quota: '9007199254740993', reserved_quota: '500' },
    } } });
  });
  await page.goto('/');
  const card = page.getByRole('region', { name: '钱包可用额度' });
  await expect(card.getByText('不含套餐额度，已扣除在途预留。')).toBeVisible();
  await expect(card.getByText('500 额度', { exact: true })).toBeVisible();
  await expect(card.getByText('(9,007,199,254,740,993 额度)', { exact: true })).toBeVisible();
  await card.getByRole('link', { name: '钱包充值' }).click();
  await expect(page.getByText('(9,007,199,254,740,993 额度)', { exact: true })).toBeVisible();
});
