import { expect, loginAsUser, test } from './fixtures';

test('wallet renewal explicitly agrees to a server quote, can be turned off, and keeps top-up distinct', async ({ page }) => {
  await loginAsUser(page);
  const quote = {
    plan_id: 'plus', plan_name: 'Plus', subscription_id: 'sub-plus',
    amount_quota: 5980, amount_cny: 29.9, terms_revision: 'fixture-terms',
    next_due_at: Math.floor(Date.now() / 1000) + 86400,
  };
  let active = false;
  const mutations: unknown[] = [];
  await page.route('**/api/users/me', (route) => route.fulfill({
    json: { success: true, data: { id: 'user-one', role: 'user', remaining: 7500, quota: 8000, used_quota: 500 } },
  }));
  await page.route('**/api/epay/info', (route) => route.fulfill({
    json: { success: true, data: { enabled: true, price: 200, amount_options: [10, 30], pay_methods: ['wxpay'] } },
  }));
  await page.route('**/api/subscription/auto-renew', async (route) => {
    const data = () => active ? { ...quote, enabled: true, status: 'enabled' } : null;
    if (route.request().method() === 'PUT') {
      const payload = route.request().postDataJSON();
      mutations.push(payload);
      active = payload.enabled;
      return route.fulfill({ json: { success: true, data: data() } });
    }
    return route.fulfill({ json: { success: true, data: data(), quotes: [quote] } });
  });
  await page.goto('/wallet?tab=subscriptions');
  const card = page.getByRole('region', { name: '自动续费' });
  const topUp = card.getByRole('link', { name: '去充值' });
  await expect(topUp).toHaveAttribute('href', '/wallet?tab=topup');
  await topUp.click();
  await expect(page).toHaveURL(/wallet\?tab=topup$/);
  await expect(page.locator('#wallet-topup')).toBeVisible();
  await expect(card).toBeHidden();
  expect(mutations).toEqual([]);
  await page.goBack();
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: '开启自动续费' }).click();
  await expect(card.getByText(/每期扣 5,980 钱包额度/)).toBeVisible();
  expect(mutations).toEqual([]);
  await card.getByRole('button', { name: '确认开启' }).click();
  await expect(card.getByRole('status').filter({ hasText: '自动续费已开启' })).toBeVisible();
  await card.getByRole('button', { name: '关闭自动续费' }).click();
  await expect(card.getByText('自动续费已关闭，本期套餐不变。')).toBeVisible();
  expect(mutations).toEqual([
    { enabled: true, subscription_id: 'sub-plus', amount_quota: 5980, amount_cny: 29.9, terms_revision: 'fixture-terms' },
    { enabled: false },
  ]);
});
