import { expect, loginAsAdmin, test } from './fixtures';

test('management pages keep selected IDs and select matching rows via the bounded ID contract', async ({ page }) => {
  await loginAsAdmin(page);
  const rows = Array.from({ length: 24 }, (_, i) => ({
    id: `channel-${i + 1}`, seq: i + 1, name: `fixture-provider-${i + 1}`,
    status: 'enabled', channel_type: 'openai_compatible', priority: 0,
  }));
  const reads: URLSearchParams[] = [];
  await page.route('**/api/channels**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname !== '/api/channels' || request.method() !== 'GET') return route.fallback();
    const p = url.searchParams;
    reads.push(p);
    const view = p.get('view');
    const filtered = rows.filter((row) => row.name.includes(p.get('search') ?? ''));
    if (view === 'selection') {
      return route.fulfill({ json: {
        success: true, view, scope: p.get('scope'), complete: true,
        ids: filtered.map((row) => row.id), total: filtered.length,
      } });
    }
    const current = Number(p.get('page'));
    const size = Number(p.get('page_size'));
    return route.fulfill({ json: {
      success: true, view, page: current, page_size: size, total: filtered.length, all_total: rows.length,
      data: filtered.slice((current - 1) * size, current * size),
    } });
  });
  await page.goto('/channels');
  await expect(page.locator('tbody tr')).toHaveCount(20);
  await page.getByRole('checkbox', { name: '全选当前页' }).check();
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page.locator('tbody tr')).toHaveCount(4);
  await expect(page.locator('.ch-batch-chip')).toContainText('20');
  await page.getByRole('button', { name: '选中全部 24 个筛选结果' }).click();
  await expect(page.locator('.ch-batch-chip')).toContainText('24');
  expect(reads.filter((params) => params.get('view') === 'selection').map((params) => params.get('scope'))).toEqual(['filtered']);
  expect(reads.every((params) => ['page', 'selection'].includes(params.get('view') ?? ''))).toBe(true);
  await page.getByRole('button', { name: '批量操作', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('.ch-batch-models code')).toHaveCount(24);
  await expect(dialog.locator('.ch-batch-models')).toContainText('channel-1');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('textbox', { name: '搜索供应商' }).fill('fixture-provider-24');
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.locator('.ch-batch-chip')).toHaveCount(0);
});
