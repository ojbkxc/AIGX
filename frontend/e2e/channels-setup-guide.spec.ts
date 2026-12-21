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
        models: [
          { id: 'guide-model', channels: rows },
          { id: 'guide-free', channels: rows.slice(0, 1),
            price: { model_name: 'guide-free', input_price: 0, output_price: 0, price_type: 'token' } },
          { id: 'other-channel-unpriced', channels: rows.slice(1) },
        ].map(({ channels, ...model }) => ({
          ...model, provider: 'openai_compatible', provider_label: 'OpenAI',
          sources: channels.map((row) => ({ kind: 'channel', channel_id: row.id, name: row.name })),
          owned_by: '', capabilities: [], aliases: [], enabled: false, default_enabled: false, model_ratio: 1,
        })),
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
  const table = page.locator('.mm-table');
  const unpriced = guide.getByRole('button', { name: '未定价', exact: true });
  await expect(table.getByRole('button', { name: 'guide-free', exact: true })).toBeVisible();
  await unpriced.click();
  await expect(unpriced).toHaveAttribute('aria-pressed', 'true');
  await expect(table.getByRole('button', { name: 'guide-model', exact: true })).toBeVisible();
  await expect(table.getByRole('button', { name: 'guide-free', exact: true })).toHaveCount(0);
  await expect(table.getByRole('button', { name: 'other-channel-unpriced', exact: true })).toHaveCount(0);
  expect(writes).toEqual([]);
  await unpriced.click();
  await expect(unpriced).toHaveAttribute('aria-pressed', 'false');
  await expect(table.getByRole('button', { name: 'guide-free', exact: true })).toBeVisible();
  await table.getByRole('row').filter({ hasText: 'guide-model' }).getByRole('button', { name: '测试', exact: true }).click();
  const testDialog = page.getByRole('dialog', { name: '测试模型' });
  await expect(testDialog).toContainText('guide-provider-a');
  await expect(testDialog).not.toContainText('guide-provider-b');
  expect(writes).toEqual([]);
});

test('published model drawer prefills only the exact direct request ID without running a forecast', async ({ page }) => {
  await loginAsAdmin(page);
  const premature: string[] = [];
  const sources = [{ kind: 'channel', channel_id: 'forecast-a', name: 'forecast-provider' }];
  const row = {
    provider: 'openai_compatible', provider_label: 'OpenAI', default_enabled: true,
    enabled: true, sources, owned_by: '', capabilities: [], aliases: ['other-alias'], model_ratio: 1,
  };
  await page.route('**/api/models/manage', (route) => route.fulfill({ json: {
    success: true, data: { providers: [], published_request_ids: ['scope/direct-model'], models: [
      { ...row, id: 'Scope/Direct-Model' },
      { ...row, id: 'not-published', aliases: ['scope/direct-model'] },
    ] },
  } }));
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (/^\/api\/routing\/(?:queue|preview)$/.test(path) || path === '/api/models/available'
      || (/^\/api\/(?:routing|models|channels)\b/.test(path) && request.method() !== 'GET')) {
      premature.push(path);
    }
  });

  await page.goto('/model-manage');
  await page.getByRole('button', { name: 'not-published', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: '模型配置' });
  await expect(drawer.getByRole('link', { name: '路由预演' })).toHaveCount(0);
  await drawer.getByRole('button', { name: '关闭', exact: true }).last().click();
  await page.getByRole('button', { name: 'Scope/Direct-Model', exact: true }).click();
  await drawer.getByRole('link', { name: '路由预演' }).click();
  await expect(page).toHaveURL(/\/routing$/);
  // 预演区块默认折叠：展开后仍保留目标模型名，且未自动发预演请求。
  const forecast = page.getByRole('region', { name: '已保存配置的候选预演' });
  await forecast.locator('summary').click();
  await expect(forecast.getByRole('textbox', { name: '输入模型名（请求名），如 gpt-4o' }))
    .toHaveValue('scope/direct-model');
  expect(premature).toEqual([]);
});
