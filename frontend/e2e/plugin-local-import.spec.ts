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
