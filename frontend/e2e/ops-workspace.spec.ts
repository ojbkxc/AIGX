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
  // MCP & Skills 已归运维工作区 rail，外层侧栏不再单独列出；侧栏只保留「Agent 配置」入口。
  await expect(sidebar.getByRole('link', { name: 'MCP & Skills', exact: true })).toHaveCount(0);
  const moreToggle = sidebar.getByRole('button', { name: '更多', exact: true });
  if (await moreToggle.isVisible()) await moreToggle.click();
  // 两页仍是同一个工作区 rail，从侧栏的 Agent 配置入口切过去。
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
