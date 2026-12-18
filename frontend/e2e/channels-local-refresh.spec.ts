import { expect, loginAsAdmin, test } from './fixtures';

test('single provider test refreshes only its row and retains search, display number, and selection', async ({ page }) => {
  const channels = [
    { id: 'fixture-a', seq: 3, name: 'fixture-alpha', status: 'enabled', channel_type: 'openai_compatible' },
    { id: 'fixture-b', seq: 4, name: 'fixture-beta', status: 'enabled', channel_type: 'openai_compatible' },
  ];
  const lists: Array<string | null> = [];
  await loginAsAdmin(page);
  await page.route('**/api/channels**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/channels/fixture-a/test') {
      return route.fulfill({ json: { success: true, data: { success: true, latency_ms: 19 } } });
    }
    if (url.pathname !== '/api/channels' || route.request().method() !== 'GET') return route.fallback();
    const id = url.searchParams.get('exact_id');
    lists.push(id);
    const data = id
      ? channels.filter((channel) => channel.id === id).map((channel) => ({ ...channel, seq: 0, response_time: 123 }))
      : channels.filter((channel) => channel.name.includes(url.searchParams.get('search') ?? ''));
    return route.fulfill({ json: { success: true, data, total: data.length, ...(url.searchParams.get('view') === 'page'
      ? { view: 'page', page: 1, page_size: 20, all_total: channels.length } : {}) } });
  });

  await page.goto('/channels');
  const search = page.getByRole('textbox', { name: '搜索供应商' });
  await expect(page.locator('tbody tr')).toHaveCount(2);
  await search.fill('fixture-alpha');
  const row = page.locator('tbody tr').filter({ hasText: 'fixture-alpha' });
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await row.getByRole('checkbox').check();
  await row.getByTitle('测试连通性').click();

  await expect(row.locator('td.col-response')).toContainText('123');
  await expect(row.locator('td.col-id')).toHaveText('3');
  await expect(row.getByRole('checkbox')).toBeChecked();
  await expect(search).toHaveValue('fixture-alpha');
  expect(lists).toEqual([null, null, 'fixture-a']);
});

for (const mode of ['exact', 'filtered', 'wrong-id'] as const) {
  test(`editing a channel uses a safe scoped read: ${mode}`, async ({ page }) => {
    await loginAsAdmin(page, { sessions: [] });
    const channels = [
      { id: 'edit-a', seq: 3, name: 'fixture-alpha', status: 'enabled', channel_type: 'openai_compatible', base_url: 'https://fixture.invalid/v1', priority: 1, weight: 1 },
      { id: 'edit-b', seq: 4, name: 'fixture-beta', status: 'enabled', channel_type: 'openai_compatible', base_url: 'https://fixture.invalid/v1', priority: 1, weight: 1 },
    ];
    let saved = false;
    const afterSave: Array<string | null> = [];
    await page.route('**/api/channels**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === '/api/channels/edit-a' && request.method() === 'PUT') {
        expect(request.postDataJSON().name).toBe('fixture-renamed');
        saved = true;
        channels[0].name = 'fixture-renamed';
        return route.fulfill({ json: { success: true, data: channels[0] } });
      }
      if (url.pathname !== '/api/channels' || request.method() !== 'GET') return route.fallback();
      const id = url.searchParams.get('exact_id');
      if (saved) afterSave.push(id);
      if (id) {
        const found = channels.find((row) => row.id === (mode === 'wrong-id' ? 'edit-b' : id));
        return route.fulfill({ json: { success: true, data: found ? [{ ...found, seq: 0 }] : [] } });
      }
      const rows = channels.filter((row) => row.name.includes(url.searchParams.get('search') ?? ''));
      return route.fulfill({ json: { success: true, view: 'page', page: 1, page_size: 20,
        data: rows, total: rows.length, all_total: channels.length } });
    });
    await page.goto('/channels');
    await expect(page.locator('tbody tr')).toHaveCount(2);
    if (mode === 'filtered') {
      await page.getByRole('textbox', { name: '搜索供应商' }).fill('fixture-alpha');
      await expect(page.locator('tbody tr')).toHaveCount(1);
    }
    const row = page.locator('tbody tr').filter({ hasText: 'fixture-alpha' });
    await row.getByRole('checkbox').check();
    const edit = page.locator('.ch-row-menu-panel').getByRole('button', { name: '编辑供应商' });
    await expect(async () => {
      if (await edit.count() === 0) await row.getByTitle('更多操作').click();
      await expect(edit).toBeVisible({ timeout: 800 });
    }).toPass({ timeout: 10_000 });
    if (mode === 'filtered') {
      // Clicking the off-screen trigger can deliver its reveal-scroll event after opening.
      // A late notification with unchanged geometry must not discard the editor entry.
      await row.evaluate(node => node.dispatchEvent(new Event('scroll')));
      await expect(edit).toBeVisible();
    }
    await edit.click();
    const modal = page.getByRole('dialog', { name: '编辑供应商' });
    await modal.getByPlaceholder('例如：OpenAI 官方').fill('fixture-renamed');
    await modal.getByRole('button', { name: '更新', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(row).toHaveCount(0);
    const renamed = page.locator('tbody tr').filter({ hasText: 'fixture-renamed' });
    if (mode === 'filtered') {
      await expect(renamed).toHaveCount(0);
      expect(afterSave).toEqual([null]);
    } else {
      await expect(renamed).toBeVisible();
      await expect(renamed.locator('td.col-id')).toHaveText('3');
      await expect(renamed.getByRole('checkbox')).toBeChecked();
      expect(afterSave).toEqual(mode === 'exact' ? ['edit-a'] : ['edit-a', null]);
    }
  });
}

for (const multi of [false, true]) {
  test(`channel failure handling ${multi ? 'protects multi-key channels and saves explicit upstream ownership' : 'saves a single-key choice'}`, async ({ page }) => {
    await loginAsAdmin(page, { sessions: [] });
    const item = {
      id: 'failure-fixture', seq: 1, name: 'failure-fixture',
      status: 'enabled', channel_type: 'openai_compatible',
      base_url: 'https://fixture.invalid/v1', priority: 1, weight: 1,
      api_keys: Array.from({ length: multi ? 2 : 1 }, (_, i) => ({
        id: `fixture-${i}`, key_hint: '••••', status: i === 0 ? 'enabled' : 'disabled',
      })),
      failure_policy: 'inherit',
    };
    const expectedPolicy = multi ? 'upstream_managed' : 'request_only';
    let writes = 0;
    await page.route('**/api/channels**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === '/api/channels/failure-fixture' && request.method() === 'PUT') {
        writes++;
        const body = request.postDataJSON();
        expect(body.failure_policy).toBe(expectedPolicy);
        expect(body.api_keys).toBeUndefined();
        item.failure_policy = body.failure_policy;
        return route.fulfill({ json: { success: true, data: item } });
      }
      if (path !== '/api/channels' || request.method() !== 'GET') return route.fallback();
      return route.fulfill({
        json: { success: true, view: 'page', page: 1, page_size: 20, data: [item], total: 1, all_total: 1 },
      });
    });

    await page.goto('/channels');
    const row = page.locator('tbody tr').filter({ hasText: item.name });
    const edit = page.locator('.ch-row-menu-panel').getByRole('button', { name: '编辑供应商' });
    const openPolicy = async () => {
      await expect(async () => {
        if (await edit.count() === 0) await row.getByTitle('更多操作').click();
        await expect(edit).toBeVisible({ timeout: 800 });
      }).toPass({ timeout: 10_000 });
      await edit.click();
      const modal = page.getByRole('dialog', { name: '编辑供应商' });
      await modal.getByText('高级配置：模型映射 / 成本价 / 上游特判 / 余额查询', { exact: true }).click();
      return modal;
    };
    const modal = await openPolicy();
    const policy = modal.getByLabel('失败处理');
    await expect(policy).toBeEnabled();
    await expect(policy).toHaveValue(multi ? 'request_only' : 'inherit');
    const inheritedPolicy = policy.locator('option[value="inherit"]');
    if (multi) {
      await expect(inheritedPolicy).toBeDisabled();
      await expect(policy.locator('option[value="request_only"]')).toBeEnabled();
      await expect(policy.locator('option[value="upstream_managed"]')).toBeEnabled();
    } else {
      await expect(inheritedPolicy).toBeEnabled();
    }
    expect(writes).toBe(0);
    await policy.selectOption(expectedPolicy);
    await modal.getByRole('button', { name: '更新', exact: true }).click();
    await expect(modal).toHaveCount(0);
    expect(writes).toBe(1);
    const reopened = (await openPolicy()).getByLabel('失败处理');
    await expect(reopened).toHaveValue(expectedPolicy);
    if (multi) await expect(reopened.locator('option[value="inherit"]')).toBeDisabled();
  });
}
