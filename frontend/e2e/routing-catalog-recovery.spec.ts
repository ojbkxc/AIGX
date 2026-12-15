import { expect, loginAsAdmin, test } from './fixtures';

test('a missing group member has a read-only catalog refresh and a management link without losing its search', async ({ page, isMobile }) => {
  await loginAsAdmin(page);
  const writes: string[] = [];
  const group = { id: 'release-ready', name: '发布准备组', model: 'public-ready', members: [] };
  await page.route('**/api/routing', async route => {
    if (route.request().method() !== 'GET') writes.push(route.request().method());
    await route.fulfill({ json: {
      revision: 'route-seed', strategy: 'weighted', sticky: 'auto', enabled: true,
      profiles: { global: {}, models: {}, groups: [group] },
      breaker: { enabled: false, threshold: 5, cooldown_secs: 30, success_threshold: 2 },
      scheduler_weights: { health_weight: 0.4, cost_weight: 0.4, rpm_weight: 0.2 },
    } });
  });
  let registered = false;
  let outage = true;
  await page.route('**/api/models/manage', route => outage
    ? route.fulfill({ status: 503 })
    : route.fulfill({ json: { success: true, data: { models: registered
      ? [{ id: 'demo-1214', provider: 'mock-provider', provider_label: '模拟供应商', enabled: true }]
      : [] } } }));
  await page.goto('/routing');
  const rail = page.getByRole('navigation', { name: '路由分区' });
  if (isMobile) await rail.getByRole('button', { name: '展开路由菜单' }).click();
  await rail.getByRole('button', { name: /发布准备组/ }).click();
  await page.getByRole('button', { name: '路由参与操作' }).click();
  await page.getByRole('menuitem', { name: '添加模型' }).click();
  const dialog = page.getByRole('dialog', { name: '添加参与模型' });
  await expect(dialog.getByRole('alert')).toContainText('读取模型目录失败');
  const management = dialog.getByRole('link', { name: '打开模型管理（新窗口）' });
  await expect(management).toHaveAttribute('href', '/model-manage');
  await expect(management).toHaveAttribute('target', '_blank');

  outage = false;
  const reload = dialog.getByRole('button', { name: '刷新模型目录', exact: true });
  await reload.click();
  const search = dialog.getByRole('textbox', { name: '搜索模型', exact: true });
  await expect(search).toBeEnabled();
  await search.fill('1214');
  await expect(dialog.getByText('没有匹配的模型', { exact: true })).toBeVisible();
  registered = true;
  await reload.click();
  await expect(search).toHaveValue('1214');
  await dialog.getByRole('checkbox', { name: /demo-1214/ }).check();
  await dialog.getByRole('button', { name: /添加 · 1/ }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('demo-1214', { exact: true }).first()).toBeVisible();
  expect(writes).toEqual([]);
});
