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
  // 抽屉里 /tools 不在固定快捷项里：它落在「更多」折叠区，展开后才能看到当前页项。
  const moreToggle = sidebar.getByRole('button', { name: '更多', exact: true });
  if (await moreToggle.isVisible()) await moreToggle.click();
  // A2A 侧栏把运维拆成两个独立菜单项，两页仍是同一个工作区 rail。
  await expect(sidebar.getByRole('link', { name: 'MCP & Skills', exact: true })).toHaveAttribute('aria-current', 'page');
  await sidebar.getByRole('link', { name: 'Agent 配置', exact: true }).click();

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
