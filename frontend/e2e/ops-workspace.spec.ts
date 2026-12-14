import { expect, loginAsAdmin, loginAsUser, test } from './fixtures';

test('one admin sidebar entry groups two independently mounted canonical pages', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/tools');
  const workspace = page.getByRole('navigation', { name: '运维工作区' });
  await expect(workspace.getByRole('link', { name: 'MCP & Skills' })).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.agent-page')).toHaveCount(0);

  const mobileMenu = page.getByRole('button', { name: '打开菜单' });
  if (await mobileMenu.isVisible()) await mobileMenu.click();
  const sidebar = page.getByRole('navigation', { name: '导航菜单' });
  await expect(sidebar.getByRole('link', { name: '运维', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(sidebar.getByRole('link', { name: 'MCP & Skills', exact: true })).toHaveCount(0);
  await sidebar.getByRole('link', { name: '运维', exact: true }).click();

  await expect(page).toHaveURL(/\/agent$/);
  await expect(workspace.getByRole('link', { name: 'AI 运维' })).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.agent-page')).toBeVisible();
  await workspace.getByRole('link', { name: 'MCP & Skills' }).click();
  await expect(page).toHaveURL(/\/tools$/);
  await expect(page.locator('.agent-page')).toHaveCount(0);
  await page.goBack();
  await expect(workspace.getByRole('link', { name: 'AI 运维' })).toHaveAttribute('aria-current', 'page');
});

test('ordinary users cannot load either admin page or trigger its endpoints', async ({ page }) => {
  const adminRequests: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (/^\/api\/(agent|tools)(\/|$)/.test(path)) adminRequests.push(path);
  });
  await loginAsUser(page);
  for (const route of ['/agent', '/tools']) {
    await page.goto(route);
    await expect(page.getByRole('heading', { name: '无权访问' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: '运维工作区' })).toHaveCount(0);
  }
  expect(adminRequests).toEqual([]);
});
