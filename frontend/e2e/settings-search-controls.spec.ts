import { test, expect, loginAsAdmin } from './fixtures';

test('settings search finds field aliases in hidden sections and opens the routed breaker control without saving', async ({ page }) => {
  await loginAsAdmin(page);
  const routingWrites: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/routing' && request.method() !== 'GET') {
      routingWrites.push(request.method());
    }
  });
  await page.goto('/settings');
  const search = page.getByRole('searchbox', { name: '搜索设置项' });
  const suggestions = page.getByRole('group', { name: '设置项', exact: true });

  await search.fill('Google');
  await expect(suggestions.getByRole('button', { name: /OAuth/ })).toHaveCount(1);
  await search.press('Enter');
  await expect(page).toHaveURL(/tab=security&section=settings-sec-oauth/);
  await expect(page.locator('#settings-sec-oauth')).toBeFocused();

  await search.fill('运营方所在地');
  await suggestions.getByRole('button', { name: /公开条款和隐私政策/ }).click();
  await expect(page.locator('#settings-sec-legal')).toBeFocused();

  await search.fill('熔断');
  await suggestions.getByRole('button', { name: /断路器/ }).click();
  await expect(page).toHaveURL(/\/routing#routing-base-strategy$/);
  const disclosure = page.locator('#routing-base-strategy');
  await expect(disclosure).toHaveAttribute('open', '');
  await expect(disclosure.locator('summary')).toBeFocused();
  await expect(disclosure.getByRole('checkbox', { name: /启用断路器/ })).toBeVisible();
  expect(routingWrites).toEqual([]);
});

test('设置搜索支持方向键、Esc 和点击外部收起', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/settings');
  const search = page.getByRole('searchbox', { name: '搜索设置项' });
  const results = page.getByRole('group', { name: '设置项', exact: true });
  await search.fill('Google');
  await search.press('ArrowDown');
  await expect(results.getByRole('button').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(search).toBeFocused();
  await expect(results).toBeHidden();
  await search.fill('Google');
  await expect(results).toBeVisible();
  await page.locator('h1').first().click();
  await expect(results).toBeHidden();
});
