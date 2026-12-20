import { expect, loginAsAdmin, test } from './fixtures';

test('plugin maintenance only reads the saved source snapshot and leaves other jobs separate', async ({ page }) => {
  await loginAsAdmin(page);
  let reads = 0;
  await page.route('**/api/plugins/sources', async route => {
    expect(route.request().method()).toBe('GET');
    reads++;
    await route.fulfill({ json: { success: true, data: {
      mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [{
        id: 'a2a-snapshot', url: 'https://example.invalid/catalog.json', revision: 2, trusted_keys: [],
        snapshot: { revision: 7, source_revision: 1, catalog_sha256: 'a'.repeat(64),
          fetched_at_utc_ms: Date.parse('2026-12-20T00:12:09Z'), schema_version: 2, entries: [], omitted_entries: 0 },
      }],
    } } });
  });
  const writes: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if ((path.startsWith('/api/plugins') || path.startsWith('/api/maintenance')) && request.method() !== 'GET')
      writes.push(request.method() + ' ' + path);
  });
  await page.goto('/settings?tab=about&section=settings-sec-maintenance');
  const panel = page.getByRole('region', { name: '插件目录维护' });
  await expect(panel.getByRole('button', { name: '读取已保存的目录快照' })).toBeVisible();
  expect(reads).toBe(0);
  await panel.getByRole('button', { name: '读取已保存的目录快照' }).click();
  await expect(panel.getByText('2026-12-20 00:12:09 UTC', { exact: true })).toBeVisible();
  await expect(panel.getByText(/此快照来自旧的来源配置/)).toBeVisible();
  await expect(panel.getByText(/喜鹊插件的清单与已安装版本检查尚未接入/)).toBeVisible();
  expect(reads).toBe(1);
  expect(writes).toEqual([]);
});
