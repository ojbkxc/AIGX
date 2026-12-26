import { expect, loginAsAdmin, test } from './fixtures';
import { emptyPluginState, installPluginMock } from './pluginFixtures';

test('plugin import rejects invalid local files before upload and retains each queued ZIP type', async ({ page, pageErrors }) => {
  await loginAsAdmin(page);
  await installPluginMock(page, emptyPluginState());
  const writes: string[] = [];
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (req.method() === 'POST' && (path.startsWith('/api/plugins/package/') || path.startsWith('/api/task-plugins/'))) writes.push(path);
  });
  await page.goto('/plugins?rail=installed');
  await page.getByRole('button', { name: '本地包 / 导入' }).click();
  const dialog = page.getByRole('dialog', { name: '安装插件 / 本地导入' });
  await dialog.getByLabel('包类型').selectOption('scheduled_task');
  await dialog.locator('input[type=file]').setInputFiles([
    { name: 'too-large.zip', mimeType: 'application/zip', buffer: Buffer.alloc(2 * 1024 * 1024 + 1) },
    { name: 'empty.js', mimeType: 'text/javascript', buffer: Buffer.alloc(0) },
    { name: 'selected.zip', mimeType: 'application/zip', buffer: Buffer.from('not inspected') },
  ]);
  await dialog.getByLabel('包类型').selectOption('package');
  const row = (name: string) => dialog.getByRole('listitem').filter({ hasText: name });
  await expect(row('too-large.zip')).toContainText('2048 KB');
  await expect(row('too-large.zip').getByRole('button', { name: '离线检查' })).toHaveCount(0);
  await expect(row('empty.js').getByRole('button', { name: '解析脚本' })).toHaveCount(0);
  await expect(row('selected.zip')).toContainText('scheduled_task');
  await expect(row('selected.zip').getByRole('button', { name: '离线检查' })).toBeVisible();
  await row('empty.js').getByRole('button', { name: '移除' }).click();
  await expect(row('empty.js')).toHaveCount(0);
  expect(writes).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('plugin source registration keeps its receipt and retries only the failed directory refresh', async ({ page, pageErrors }) => {
  await loginAsAdmin(page);
  await installPluginMock(page, emptyPluginState());
  const writes: string[] = [];
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (!['GET', 'HEAD'].includes(req.method()) && path.startsWith('/api/plugins/sources')) {
      writes.push(req.method() + ' ' + path);
    }
  });
  let refreshCount = 0;
  await page.route('**/api/plugins/sources/example/refresh', route => {
    if (++refreshCount === 1) return route.fulfill({ status: 503, json: { success: false } });
    return route.fulfill({ json: { success: true, data: {
      mode: 'plugin_source_catalog_snapshot', install_approved: false, runtime_authorized: false,
      source: { id: 'example', url: 'https://plugins.example.test/catalog.json', revision: 1, trusted_keys: [],
        snapshot: { revision: 1, source_revision: 1, catalog_sha256: 'a'.repeat(64), fetched_at_utc_ms: 1,
          schema_version: 2, entries: [], omitted_entries: 0 } },
    } } });
  });
  await page.goto('/plugins?rail=installed');
  await page.getByRole('button', { name: '本地包 / 导入' }).click();
  const dialog = page.getByRole('dialog', { name: '安装插件 / 本地导入' });
  await dialog.getByRole('tab', { name: '在线地址' }).click();
  await dialog.getByLabel('在线目录地址').fill('https://plugins.example.test/catalog.json');
  await dialog.getByLabel('源标识').fill('example');
  await dialog.getByLabel('签名格式').selectOption('a2a_task_v1');
  await expect(dialog.getByRole('button', { name: '添加并刷新' })).toBeDisabled();
  await expect(dialog.getByRole('link', { name: '前往安装管理' })).toHaveAttribute('href', '/plugin-installations');
  expect(writes).toEqual([]);
  await dialog.getByLabel('签名格式').selectOption('detached_zip_sha256');
  await dialog.getByRole('button', { name: '添加并刷新' }).click();
  await expect(dialog).toContainText('已添加插件源：example');
  await expect(dialog).toContainText('刷新插件源目录失败：example');
  await dialog.getByRole('button', { name: '刷新目录', exact: true }).click();
  await expect(dialog).toContainText('已刷新目录快照：example');
  await expect(dialog.getByRole('button', { name: '刷新目录', exact: true })).toHaveCount(0);
  expect(writes).toEqual(['PUT /api/plugins/sources/example', 'POST /api/plugins/sources/example/refresh',
    'POST /api/plugins/sources/example/refresh']);
  // Chromium reports the deliberately injected first refresh HTTP 503; no other errors are allowed.
  expect(pageErrors).toEqual(['console: Failed to load resource: the server responded with a status of 503 (Service Unavailable)']);
});
