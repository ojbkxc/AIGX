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
  const actions = page.getByRole('navigation', { name: '快捷操作', exact: true });
  await actions.locator('summary').click();
  await actions.getByRole('link', { name: '调整限额', exact: true }).click();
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
  await expect(drawer.getByRole('link', { name: '网关 Key' })).toBeVisible();
  await expect(drawer.getByRole('link', { name: '我的订单' })).toHaveCount(0);
  await more.click();
  await expect(drawer.getByRole('link', { name: '我的订单' })).toBeVisible();
  await expect(drawer.getByRole('link', { name: '设置', exact: true })).toHaveCount(0);
  await drawer.getByRole('link', { name: '报表', exact: true }).click();
  await expect(drawer).toHaveCount(0);
});

test('customers get five mobile shortcuts and the composer stays above the bar', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginAsUser(page);
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '移动端常用导航' });
  await expect(nav.getByRole('link')).toHaveText(['首页', '聊天', '密钥', '钱包', '我的']);
  await expect(nav.getByRole('link', { name: '首页' })).toHaveAttribute('aria-current', 'page');
  await nav.getByRole('link', { name: '聊天' }).click();
  await expect(nav.getByRole('link', { name: '聊天' })).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.asst-composer-wrap')).toHaveCSS('bottom', '50px');
  const input = page.getByRole('textbox', { name: '聊天输入框' });
  await input.focus();
  await expect(nav).toBeHidden();
  await expect(page.locator('.asst-composer-wrap')).toHaveCSS('bottom', '50px');
  await input.blur();
  await expect(nav).toBeVisible();

  await page.goto('/chat/images');
  await expect(nav.getByRole('link', { name: '聊天' })).toHaveAttribute('aria-current', 'page');
  await expect(nav.getByRole('link', { name: '首页' })).not.toHaveAttribute('aria-current', 'page');
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(nav).toBeHidden();
  await expect(page.locator('.sidebar-desktop')).toHaveCSS('display', 'contents');
});

test('administrators keep their separate mobile drawer without customer shortcuts', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginAsAdmin(page);
  await page.goto('/');
  await expect(page.locator('.mobile-primary-nav')).toHaveCount(0);
  await page.getByRole('button', { name: '打开菜单' }).click();
  const drawer = page.getByRole('dialog', { name: '导航菜单' });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole('link', { name: '模型管理', exact: true })).toBeVisible();
  // 账号 / 签到中心 / 路由 / 定时任务 / 自动维护 已收进插件页六子 tab，不再占外层侧栏。
  await expect(drawer.getByRole('link', { name: '账号', exact: true })).toHaveCount(0);
  await drawer.getByRole('button', { name: '更多', exact: true }).click();
  await expect(drawer.getByRole('link', { name: '用户管理' })).toBeVisible();
});
