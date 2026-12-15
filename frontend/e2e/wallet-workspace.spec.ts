import { expect, loginAsAdmin, loginAsUser, test } from './fixtures';

const ledger = {
  entries: [{
    id: 'fixture-topup-1', kind: 'topup', delta_quota: '10100',
    balance_before_quota: '500', balance_after_quota: '10600', created_at: 1762000000,
    reference: 'order-fixture',
  }],
  available_quota: '10500', reserved_quota: '100', book_balance_quota: '10600',
  coverage: 'recorded_only', reconciliation: 'gap', next_cursor: null,
};

test('管理员从个人中心打开个人钱包，能区分账面、预留以及平台订单', async ({ page }) => {
  await loginAsAdmin(page);
  await page.route('**/api/user/wallet/ledger?*', (route) => route.fulfill({ json: { success: true, data: ledger } }));
  await page.goto('/profile');
  await page.getByRole('link', { name: '打开个人钱包' }).click();
  await expect(page).toHaveURL(/\/wallet$/);
  await expect(page.getByRole('link', { name: '查看平台订单管理' })).toHaveAttribute('href', '/orders-admin');
  await expect(page.getByText('order-fixture')).toBeVisible();
  await expect(page.getByText(/账面额度 10,600.*在途预留 100.*可用额度 10,500/)).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: '部分额度变动可能未显示，流水可能与余额不一致。' })).toBeVisible();
  await expect(page.getByText(/请勿按此表认定已对账/)).toHaveCount(0);
});

test('非管理员的页面不会请求其他用户的额度流水', async ({ page }) => {
  await loginAsUser(page);
  let requested = false;
  await page.route('**/api/users/client-other/quota-ledger?*', (route) => {
    requested = true;
    return route.fulfill({ status: 403, json: {} });
  });
  await page.goto('/wallet-ledger/client-other');
  await expect(page.getByText(/此页面仅管理员可用/)).toBeVisible();
  await expect(page.getByRole('heading', { name: '用户额度流水' })).toHaveCount(0);
  expect(requested).toBe(false);
});

test('大额钱包余额从亿升到万亿，并保留完整额度', async ({ page }) => {
  await loginAsUser(page);
  await page.route('**/api/users/me', async (route) => {
    const original = await route.fetch();
    const body = await original.json();
    await route.fulfill({
      response: original,
      json: { ...body, data: { ...body.data, remaining: 999_999_916_000_000, used_quota: 25_000_000 } },
    });
  });
  await page.goto('/wallet');
  await expect(page.getByText('2.5千万 额度', { exact: true })).toBeVisible();
  await expect(page.getByText('999.99万亿 额度', { exact: true })).toBeVisible();
  await expect(page.getByText('(999,999,916,000,000 额度)', { exact: true })).toBeVisible();
  await expect(page.getByText('9,999,999.16亿 额度', { exact: true })).toHaveCount(0);
});
