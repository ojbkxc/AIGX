import { test, expect, loginAsAdmin } from './fixtures';

const channelRows = [
  { id: 'same-provider-1', name: '同供应直连甲', channel_type: 'openai_compatible', status: 'enabled', models: ['raw-provider-model'], priority: 10, weight: 2 },
  { id: 'same-provider-2', name: '同供应直连乙', channel_type: 'openai_compatible', status: 'enabled', models: ['raw-provider-model'], priority: 10, weight: 1 },
  { id: 'disabled-channel', name: '已停用直连', channel_type: 'openai_compatible', status: 'disabled', models: ['raw-provider-model'], priority: 10, weight: 1 },
  { id: 'plugin-channel', name: '不应重复出现的插件渠道', channel_type: 'plugin', status: 'enabled', models: ['raw-provider-model'], priority: 10, weight: 1 },
];

test.beforeEach(async ({ page }) => {
  await loginAsAdmin(page);
  // 浏览器测试只访问静态测试服务；不准触发任何模型数据面或真实上游。
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== '127.0.0.1' || url.pathname.startsWith('/v1/')) {
      await route.abort();
      return;
    }
    await route.fallback();
  });
});

test('同供应的启用普通渠道以不同账号行显示，不重复列出插件渠道', async ({ page }) => {
  const writes: string[] = [];
  await page.route('**/api/**', async (route) => {
    if (!['GET', 'HEAD'].includes(route.request().method())) {
      writes.push(route.request().url());
      await route.abort();
      return;
    }
    await route.fallback();
  });
  await page.route(/\/api\/channels(?:\?|$)/, (route) => route.fulfill({
    json: { success: true, data: channelRows, page: 1, page_size: 0, total: channelRows.length },
  }));
  await page.route('**/api/models/manage', (route) => route.fulfill({
    json: {
      success: true,
      data: {
        providers: [],
        published_request_ids: ['shared-public-alias'],
        models: [{
          id: 'raw-provider-model', provider: 'openai_compatible', provider_label: 'OpenAI',
          enabled: true, default_enabled: true, capabilities: [], owned_by: '', model_ratio: 1,
          aliases: ['shared-public-alias'],
          alias_entries: [{ alias: 'shared-public-alias', enabled: true }],
          sources: channelRows.map(channel => ({ kind: 'channel', channel_id: channel.id, name: channel.name })),
        }],
      },
    },
  }));
  await page.goto('/routing');
  const first = page.locator('[data-route-account="same-provider-1"]');
  const second = page.locator('[data-route-account="same-provider-2"]');
  await expect(first).toBeVisible();
  await expect(first).toContainText('同供应直连甲');
  await expect(second).toBeVisible();
  await expect(second).toContainText('同供应直连乙');
  await expect(page.locator('[data-route-account="disabled-channel"]')).toHaveCount(0);
  await expect(page.locator('[data-route-account="plugin-channel"]')).toHaveCount(0);
  const aliases = page.getByRole('combobox', { name: '筛选模型别名' });
  await expect(aliases.getByRole('option', { name: 'shared-public-alias', exact: true })).toHaveCount(1);
  await expect(aliases.getByRole('option', { name: 'raw-provider-model', exact: true })).toHaveCount(0);
  await aliases.selectOption('shared-public-alias');
  await expect(first).toBeVisible();
  await expect(second).toBeVisible();

  await aliases.selectOption('');
  const showDisabled = page.getByRole('checkbox', { name: '显示已停用供应渠道' });
  const disabled = page.locator('[data-route-account="disabled-channel"]');
  await showDisabled.check();
  await expect(disabled).toBeVisible();
  await expect(disabled).toContainText('已停用');
  await expect(disabled.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  await expect(page.locator('[data-route-account="plugin-channel"]')).toHaveCount(0);
  await showDisabled.uncheck();
  await expect(disabled).toHaveCount(0);
  expect(writes).toEqual([]);
});

for (const status of [403, 503]) {
  test(`普通渠道读取失败 (${status}) 不显示未确认账号`, async ({ page }) => {
    await page.route(/\/api\/channels(?:\?|$)/, (route) => route.fulfill({
      status,
      json: { success: false, error: { message: '渠道列表不可用' } },
    }));
    await page.goto('/routing');
    await expect(page.getByText(/无法读取账号组/)).toBeVisible();
    await expect(page.locator('[data-route-account]')).toHaveCount(0);
  });
}
