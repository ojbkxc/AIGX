import { expect, loginAsUser, test } from './fixtures';

test('wallet plan terms and per-package balances stay explicit', async ({ page }) => {
  await loginAsUser(page);
  const now = Math.floor(Date.now() / 1000);
  let payCalls = 0;
  const plusId = 'dfc49572-2e3b-4d9f-a675-f26d7737739b';
  await page.route('**/api/users/me', (route) => route.fulfill({
    json: {
      success: true,
      data: {
        id: 'wallet-fixture', email: 'u@example.com', role: 'user', quota: 2000, used_quota: 100,
        remaining: 99999, wallet_balance: { available_quota: '750', reserved_quota: '20' },
      },
    },
  }));
  await page.route('**/api/epay/info', (route) => route.fulfill({
    json: { success: true, data: { enabled: true, price: 200, amount_options: [10, 30], pay_methods: ['wxpay'] } },
  }));
  await page.route('**/api/subscription/plans', (route) => route.fulfill({
    json: {
      success: true,
      data: [{
        id: plusId, name: 'Plus', price: 30, description: '30 天 6000 额度',
        duration_unit: 'day', duration_value: 30, total_amount: 6000,
        quota_reset_period: 'never', allow_balance_pay: true, allow_wallet_overflow: false,
        usage_pack_ratio: 0.85, block_same_plan_overlap: false,
      }],
    },
  }));
  await page.route('**/api/subscription/self', (route) => route.fulfill({
    json: {
      success: true,
      data: [
        {
          id: 'plus-active', user_id: 'wallet-fixture', plan_id: plusId, plan_name: 'Plus', status: 'active',
          billing_mode: 'token', start_time: now - 60, end_time: now + 86400,
          amount_total: 6000, amount_used: 500, amount_reserved: 0, next_reset_time: 0,
        },
        {
          id: 'legacy-active', user_id: 'wallet-fixture', plan_id: 'legacy', plan_name: '旧按次月卡',
          status: 'active', billing_mode: 'count', start_time: now - 60, end_time: now + 86400,
          amount_total: 1000, amount_used: 100, next_reset_time: 0,
        },
        {
          id: 'expired-pack', user_id: 'wallet-fixture', plan_id: 'expired', plan_name: '过期包',
          status: 'active', billing_mode: 'token', start_time: now - 7200, end_time: now - 60,
          amount_total: 5000, amount_used: 0, amount_reserved: 0, next_reset_time: 0,
        },
      ],
    },
  }));
  await page.route('**/api/subscription/auto-renew', (route) => route.fulfill({
    json: { success: true, data: null, quotes: [] },
  }));
  await page.route('**/api/subscription/balance/pay', (route) => {
    payCalls += 1;
    return route.fulfill({ status: 400, json: { success: false, error: 'unexpected payment attempt' } });
  });

  await page.goto('/wallet?tab=subscriptions');
  const table = page.getByRole('table', { name: '当前套餐额度包' });
  await expect(table).toBeVisible();
  await expect(table).toContainText('Plus');
  await expect(table).toContainText('旧按次月卡');
  await expect(table).not.toContainText('过期包');
  await expect(table).toContainText('预占额度：0 额度');
  await expect(table).toContainText('已用（含预占）：100 额度');
  await expect(page.getByText('每笔额度单独列出，按到期时间排列，不计入钱包余额；已过期额度包不计入当前可用额度，也不显示为当前额度包。')).toBeVisible();
  await expect(page.getByText('部分旧额度包未提供预占拆分，其中的「已用（含预占）」可能包含在途预占。')).toBeVisible();
  await expect(page.getByText('钱包可用额度', { exact: true })).toBeVisible();
  await expect(page.getByText('750 额度', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /其他订阅记录（1）/ })).toBeVisible();

  const planCard = page.locator('.wallet-plan-card').filter({ hasText: 'Plus' });
  await expect(planCard).toContainText('×0.85');
  await expect(planCard).toContainText('本套餐每次购买为独立额度包，自购买生效起 30 天有效。');
  await expect(planCard).toContainText('已有额度包保留至原到期时间，不合并、不清空、不延长。');
  await expect(planCard).toContainText('购买不会自动续费。如需续费，请在「自动续费」中主动确认；自动续费仅从钱包扣款，不会自动充值。');
  await planCard.getByRole('button', { name: '余额购买' }).click();
  const dialog = page.getByRole('dialog', { name: '确认购买订阅' });
  await expect(dialog).toContainText('用量计费倍率：×0.85');
  await expect(dialog).toContainText('本套餐每次购买为独立额度包，自购买生效起 30 天有效。');
  await expect(dialog).toContainText('现有额度包：Plus · 剩余 5,500 额度，到期');
  await expect(dialog).toContainText('购买不会自动续费。如需续费，请在「自动续费」中主动确认；自动续费仅从钱包扣款，不会自动充值。');
  expect(payCalls).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});
