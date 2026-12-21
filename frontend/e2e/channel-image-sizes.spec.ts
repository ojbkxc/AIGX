import { expect, loginAsAdmin, test } from './fixtures';

test('edits exact size declarations without rewriting them on unrelated saves', async ({ page }) => {
  await loginAsAdmin(page, { sessions: [] });
  const id = 'size-fixture';
  let channel = {
    id, seq: 1, name: 'image-fixture', status: 'enabled', channel_type: 'openai_compatible',
    base_url: 'https://fixture.invalid/v1', priority: 1, weight: 1, models: ['provider/Exact-V1'],
    quirks: { image_generation_sizes: [{ upstream_model: 'provider/Exact-V1', sizes: ['1024x1024'] }] },
  };
  const declarations: unknown[] = [];
  await page.route('**/api/channels**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === `/api/channels/${id}` && route.request().method() === 'PUT') {
      const body = route.request().postDataJSON();
      declarations.push(body.quirks.image_generation_sizes);
      channel = { ...channel, name: body.name, quirks: { ...channel.quirks, ...body.quirks } };
      return route.fulfill({ json: { success: true, data: channel } });
    }
    if (url.pathname === '/api/channels' && route.request().method() === 'GET') {
      return route.fulfill({ json: {
        success: true, view: 'page', page: 1, page_size: 20, data: [channel], total: 1, all_total: 1,
      } });
    }
    return route.fallback();
  });
  await page.goto('/channels');
  const dialog = page.getByRole('dialog', { name: '编辑供应商' });
  const open = async () => {
    const more = page.locator('tbody tr').filter({ hasText: 'image-fixture' }).getByTitle('更多操作');
    const edit = page.locator('.ch-row-menu-panel').getByRole('button', { name: '编辑供应商' });
    await more.scrollIntoViewIfNeeded();
    await expect(async () => {
      if (!await edit.isVisible()) await more.click();
      await expect(edit).toBeVisible({ timeout: 800 });
    }).toPass({ timeout: 8_000 });
    await edit.click();
    await dialog.getByText('高级配置：模型映射 / 成本价 / 上游特判 / 余额查询').click();
    await dialog.getByText('上游特判（预置供应商会自动填好，一般不用手改）').click();
    await expect(dialog.getByLabel('图片生成尺寸声明')).toBeVisible();
  };
  const sizes = dialog.getByLabel('图片生成尺寸声明');
  const save = dialog.getByRole('button', { name: '更新', exact: true });

  await open();
  await expect(sizes).toHaveValue('provider/Exact-V1 = 1024x1024');
  await dialog.getByPlaceholder('例如：OpenAI 官方').fill('image-fixture renamed');
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('image-fixture renamed', { exact: true })).toBeVisible();
  expect(declarations).toEqual([undefined]);

  await open();
  await sizes.fill('provider/Exact-V1 = 9999x9999');
  await save.click();
  await expect(dialog.getByText(/图片尺寸声明无效/)).toBeVisible();
  expect(declarations).toEqual([undefined]);
  await sizes.fill('provider/Exact-V1 = 1024x1024, 1536x1024');
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(declarations).toEqual([undefined, [{ upstream_model: 'provider/Exact-V1', sizes: ['1024x1024', '1536x1024'] }]]);

  await open();
  await expect(sizes).toHaveValue('provider/Exact-V1 = 1024x1024, 1536x1024');
  await sizes.fill('');
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(declarations[declarations.length - 1]).toEqual([]);
});
