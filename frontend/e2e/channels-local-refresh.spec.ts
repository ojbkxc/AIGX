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
