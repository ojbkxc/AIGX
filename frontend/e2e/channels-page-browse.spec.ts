import { expect, loginAsAdmin, test } from './fixtures';

test('channel browse requests only the current server page and sends filters, preserving exact links', async ({ page }) => {
  await loginAsAdmin(page);
  const requests: URLSearchParams[] = [];
  const rows = Array.from({ length: 22 }, (_, i) => ({
    id: `provider-${i + 1}`, name: `Provider ${i + 1}`, seq: i + 1,
    channel_type: 'openai_compatible', status: 'enabled', priority: 1,
  }));
  await page.route('**/api/channels**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/api/channels' || route.request().method() !== 'GET') return route.fallback();
    requests.push(url.searchParams);
    if (url.searchParams.get('view') !== 'page') return route.fulfill({ json: { success: true, data: rows } });
    const current = Number(url.searchParams.get('page'));
    const size = Number(url.searchParams.get('page_size'));
    const filtered = url.searchParams.get('search') ? rows.slice(-2) : rows;
    return route.fulfill({ json: {
      success: true, view: 'page', page: current, page_size: size, total: filtered.length, all_total: rows.length,
      data: filtered.slice((current - 1) * size, current * size),
    } });
  });
  await page.goto('/channels?browse=page');
  const browse = page.getByRole('region', { name: '分页浏览渠道' });
  await expect(browse.locator('tbody tr')).toHaveCount(20);
  await expect(browse.getByRole('status')).toHaveText('第 1 / 2 页 · 22 个匹配 · 共 22 个渠道');
  await expect(browse.getByRole('checkbox')).toHaveCount(0);
  await browse.getByRole('link', { name: '下一页' }).click();
  await expect(browse.locator('tbody tr')).toHaveCount(2);
  await expect(browse.getByRole('status')).toHaveText('第 2 / 2 页 · 22 个匹配 · 共 22 个渠道');
  await browse.getByRole('textbox', { name: '搜索供应商' }).fill('Provider 2');
  if (page.viewportSize()!.width <= 767) {
    const toggle = browse.getByRole('button', { name: '筛选', exact: true });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
  }
  await browse.getByRole('combobox', { name: '形态', exact: true }).selectOption('key');
  await browse.getByRole('button', { name: '应用筛选' }).click();
  await expect(browse.getByRole('status')).toHaveText('第 1 / 1 页 · 2 个匹配 · 共 22 个渠道');
  expect(requests.map((params) => params.get('view'))).toEqual(['page', 'page', 'page']);
  expect(requests[2].get('search')).toBe('Provider 2');
  expect(requests[2].get('kind')).toBe('key');
  expect(requests[2].get('page')).toBe('1');
  const target = browse.getByRole('row', { name: /Provider 22/ }).getByRole('link', { name: '在管理列表打开' });
  await expect(target).toHaveAttribute('href', '/channels?channel_id=provider-22');
});

test('old server results are never shown as a page or silently re-fetched in full', async ({ page }) => {
  await loginAsAdmin(page);
  const views: Array<string | null> = [];
  await page.route('**/api/channels**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/api/channels') return route.fallback();
    views.push(url.searchParams.get('view'));
    return route.fulfill({ json: { success: true, data: [{ id: 'legacy', name: 'legacy-channel' }] } });
  });
  await page.goto('/channels?browse=page');
  const browse = page.getByRole('region', { name: '分页浏览渠道' });
  await expect(browse.getByRole('alert')).toContainText('服务器未返回有效分页数据');
  await expect(browse.locator('tbody tr')).toHaveCount(0);
  expect(views).toEqual(['page']);
  await browse.getByRole('link', { name: '返回完整管理列表' }).click();
  await expect(page.locator('td.col-name')).toContainText('legacy-channel');
  expect(views).toEqual(['page', null]);
});

test('an out-of-range page keeps exact counts and offers a link to the last valid page', async ({ page }) => {
  await loginAsAdmin(page);
  await page.route('**/api/channels**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/api/channels') return route.fallback();
    const number = Number(url.searchParams.get('page'));
    return route.fulfill({ json: {
      success: true, view: 'page', page: number, page_size: 20, total: 1, all_total: 60,
      data: number === 1 ? [{ id: 'remaining', seq: 59, name: 'remaining-provider' }] : [],
    } });
  });
  await page.goto('/channels?browse=page&page=9');
  const browse = page.getByRole('region', { name: '分页浏览渠道' });
  await expect(browse.getByRole('status')).toHaveText('第 9 / 1 页 · 1 个匹配 · 共 60 个渠道');
  await browse.getByRole('link', { name: '返回最后一页' }).click();
  await expect(browse.getByRole('status')).toHaveText('第 1 / 1 页 · 1 个匹配 · 共 60 个渠道');
  await expect(browse.getByRole('row', { name: /remaining-provider/ })).toBeVisible();
});

test('供应商搜索常驻，手机可展开筛选并在收起后重置', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/channels');
  const panel = page.locator('.ch-filters');
  const toggle = page.locator('.filter-disclosure').filter({ has: panel }).locator('.filter-disclosure-toggle');
  const search = page.locator('.channels-search input');
  await expect(search).toBeVisible();
  if (page.viewportSize()!.width <= 767) {
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(panel).toBeHidden();
    await toggle.click();
  }
  await expect(panel).toBeVisible();
  await panel.locator('.ch-seg').first().locator('button').nth(1).click();
  await toggle.click();
  await expect(panel).toBeHidden();
  await expect(toggle.locator('.filter-disclosure-count')).toContainText('1');
  await expect(search).toBeVisible();
  await page.getByRole('button', { name: '重置高级筛选' }).click();
  await expect(toggle.locator('.filter-disclosure-count')).toHaveCount(0);
});
