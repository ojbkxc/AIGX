import { expect, loginAsAdmin, test } from './fixtures';

test('upstream retry ownership is opt-in and survives reopening the channel editor', async ({ page }) => {
  await loginAsAdmin(page, { sessions: [] });
  const id = 'retry-fixture';
  const name = 'retry-fixture';
  let channel = {
    id, seq: 1, name, status: 'enabled', channel_type: 'openai_compatible',
    base_url: 'https://fixture.invalid/v1', priority: 1, weight: 1, models: ['fixture-model'],
    failure_policy: 'request_only',
  };
  const saved: string[] = [];
  await page.route('**/api/channels**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (path === `/api/channels/${id}` && method === 'PUT') {
      const body = route.request().postDataJSON();
      saved.push(body.failure_policy);
      channel = { ...channel, failure_policy: body.failure_policy };
      return route.fulfill({ json: { success: true, data: channel } });
    }
    if (path === '/api/channels' && method === 'GET') {
      return route.fulfill({ json: {
        success: true, view: 'page', page: 1, page_size: 20, data: [channel], total: 1, all_total: 1,
      } });
    }
    return route.fallback();
  });
  await page.goto('/channels');
  const dialog = page.getByRole('dialog', { name: '编辑供应商' });
  const open = async () => {
    const more = page.locator('tbody tr').filter({ hasText: name }).getByTitle('更多操作');
    const edit = page.locator('.ch-row-menu-panel').getByRole('button', { name: '编辑供应商' });
    await more.scrollIntoViewIfNeeded();
    await expect(async () => {
      if (!await edit.isVisible()) await more.click();
      await expect(edit).toBeVisible({ timeout: 800 });
    }).toPass({ timeout: 8000 });
    await edit.click();
    await dialog.getByText('高级配置：模型映射 / 成本价 / 上游特判 / 余额查询').click();
  };
  const policy = dialog.getByLabel('失败处理');
  const save = dialog.getByRole('button', { name: '更新', exact: true });

  await open();
  await expect(policy).toHaveValue('request_only');
  await policy.selectOption('upstream_managed');
  await expect(dialog.getByText(/AIGX 不再重复请求该网关/)).toBeVisible();
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(saved).toEqual(['upstream_managed']);

  await open();
  await expect(policy).toHaveValue('upstream_managed');
  await policy.selectOption('request_only');
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(saved).toEqual(['upstream_managed', 'request_only']);
});
