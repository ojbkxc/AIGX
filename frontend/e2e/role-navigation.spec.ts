import { test, expect, loginAsAdmin, loginAsUser } from './fixtures';
import type { Page } from '@playwright/test';

async function openSearch(page: Page) {
  const mobile = (page.viewportSize()?.width ?? 1280) <= 767;
  const root = page.locator(mobile ? '.mobile-topbar' : '.sidebar-desktop');
  await root.getByRole('button', { name: '搜索页面与配置项', exact: true }).click();
  return page.getByRole('dialog', { name: '全局搜索' });
}

test('customer model search lands on the matching public price without the admin route', async ({ page }) => {
  await loginAsUser(page);
  await page.route('**/api/models/available', (route) => route.fulfill({
    json: { success: true, data: ['org/demo'] },
  }));
  await page.route('**/api/pricing/public', (route) => route.fulfill({
    json: { success: true, data: { models: ['org/demo', 'org/demo-alt'].map((model_name) => ({
      model_name, input_price: 1, output_price: 2, listed: true, priced: true, price_type: 'token',
    })), currencies: { CNY: 7.3 } } },
  }));
  await page.goto('/');
  const search = await openSearch(page);
  await search.getByRole('textbox', { name: '全局搜索' }).fill('org/demo');
  await search.getByRole('button', { name: /org\/demo/ }).click();
  await expect(page).toHaveURL(/\/pricing\?model=org%2Fdemo$/i);
  await expect(page.getByRole('textbox', { name: '搜索模型' })).toHaveValue('org/demo');
  await expect(page.getByText('org/demo', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('org/demo-alt', { exact: true })).toHaveCount(0);
});

test('administrator searches by record ID and the dashboard opens the limits form directly', async ({ page }) => {
  await loginAsAdmin(page);
  const user = { id: 'opaque-user-17', email: 'example@example.invalid', username: 'needle-account', role: 'user' };
  await page.route(/\/api\/users\?/, (route) => route.fulfill({
    json: { success: true, data: [user], total: 1 },
  }));
  await page.goto('/');
  await page.getByRole('link', { name: '调整限额' }).click();
  await expect(page).toHaveURL(/\/settings\?tab=limit$/);
  const search = await openSearch(page);
  await search.getByRole('textbox', { name: '全局搜索' }).fill(user.username);
  const exactRequest = page.waitForRequest((request) =>
    new URL(request.url()).searchParams.get('user_id') === user.id,
  );
  await search.getByRole('button', { name: new RegExp(user.email) }).click();
  await exactRequest;
  await expect(page).toHaveURL(/\/users\?user_id=opaque-user-17$/);
  await expect(page.getByRole('button', { name: '清除筛选' })).toBeVisible();
});

test('mobile drawer closes even when selecting the already open dashboard', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginAsUser(page);
  await page.goto('/');
  await page.getByRole('button', { name: '打开菜单' }).click();
  const drawer = page.getByRole('dialog', { name: '导航菜单' });
  const more = drawer.getByRole('button', { name: '更多', exact: true });
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await expect(drawer.getByRole('link', { name: 'API 密钥' })).toBeVisible();
  await expect(drawer.getByRole('link', { name: '我的订单' })).toHaveCount(0);
  await more.click();
  await expect(drawer.getByRole('link', { name: '我的订单' })).toBeVisible();
  await expect(drawer.getByRole('link', { name: '系统设置' })).toHaveCount(0);
  await drawer.getByRole('link', { name: '仪表盘' }).click();
  await expect(drawer).toHaveCount(0);
});
