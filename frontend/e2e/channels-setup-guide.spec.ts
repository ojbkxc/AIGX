import { expect, loginAsAdmin, test } from './fixtures';

test('the channel guide preserves scope, opens only read-only choices, and never tests or enables automatically', async ({ page }) => {
  await loginAsAdmin(page);
  const reads: Array<string | null> = [];
  const writes: string[] = [];
  const rows = [
    { id: 'guide-a', seq: 1, name: 'guide-provider-a', status: 'enabled', channel_type: 'openai_compatible', models: ['guide-model'] },
    { id: 'guide-b', seq: 2, name: 'guide-provider-b', status: 'enabled', channel_type: 'openai_compatible', models: ['guide-model'] },
  ];
  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() !== 'GET' && /^\/api\/(channels|models)\b/.test(url.pathname)) {
      writes.push(url.pathname);
      return route.fulfill({ json: { success: true } });
    }
    if (url.pathname === '/api/channels' && req.method() === 'GET') {
      reads.push(url.searchParams.get('exact_id'));
      // The initial exact management entry gets a scoped row. A subsequent
      // guide list read simulates a legacy backend returning other rows too.
      const data = reads.length === 1 ? rows.slice(0, 1) : rows;
      return route.fulfill({ json: { success: true, data, total: data.length } });
    }
    if (url.pathname === '/api/models/manage') {
      return route.fulfill({ json: { success: true, data: {
        providers: [],
        models: [{
          id: 'guide-model', provider: 'openai_compatible', provider_label: 'OpenAI',
          sources: rows.map((row) => ({ kind: 'channel', channel_id: row.id, name: row.name })),
          owned_by: '', capabilities: [], aliases: [], enabled: false, default_enabled: false, model_ratio: 1,
        }],
      } } });
    }
    return route.fallback();
  });

  await page.goto('/channels?channel_id=guide-a');
  const entry = page.locator('.ch-setup-guide');
  await entry.locator('summary').click();
  await entry.getByRole('link', { name: '打开该渠道的模型管理' }).click();
  await expect(page).toHaveURL(/\/model-manage\?channel_id=guide-a&setup=1/);
  const guide = page.locator('.ch-setup-guide');
  await expect(guide).toContainText('guide-provider-a');
  await expect(guide.locator('li')).toHaveCount(6);
  expect(writes).toEqual([]);

  await guide.getByRole('button', { name: '查看该渠道的拉取选项' }).click();
  const modal = page.getByRole('dialog', { name: '获取模型' });
  await expect(modal.locator('.mm-fetch-row')).toHaveCount(1);
  await expect(modal).toContainText('guide-provider-a');
  await expect(modal).not.toContainText('guide-provider-b');
  await expect(modal.getByRole('button', { name: '全部拉取' })).toHaveCount(0);
  expect(reads).toContain('guide-a');
  expect(writes).toEqual([]);

  await modal.getByRole('button', { name: '关闭', exact: true }).last().click();
  await expect(guide.getByRole('link', { name: '打开路由管理' })).toHaveAttribute('href', '/routing');
  await guide.getByRole('link', { name: '查看定价所在的模型表' }).click();
  await expect(page).toHaveURL(/#channel-setup-models$/);
  await page.getByRole('button', { name: '测试', exact: true }).click();
  const testDialog = page.getByRole('dialog', { name: '测试模型' });
  await expect(testDialog).toContainText('guide-provider-a');
  await expect(testDialog).not.toContainText('guide-provider-b');
  expect(writes).toEqual([]);
});
