import { expect, loginAsAdmin, test } from './fixtures';

test('plugin maintenance shows real task state and only writes on explicit actions', async ({ page }) => {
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
  const startedAt = Date.parse('2026-12-20T06:30:00Z');
  let overviewReads = 0;
  await page.route('**/api/maintenance**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && path === '/api/maintenance') {
      overviewReads++;
      await route.fulfill({ json: { success: true, data: {
        tasks: [{
          id: 'pluginCatalogCheck', label: '插件目录检查', description: '刷新原生插件目录并检查更新',
          unit: 'minutes', runner: 'backend', enabled: true, interval: 360, min: 1, max: 1440,
          defaultInterval: 360, running: false, lastRunAt: startedAt + 1000,
          lastAttemptAt: startedAt, lastSuccessAt: startedAt + 1000,
          lastResult: '成功 1 个插件，跳过 1，失败 0', lastError: null, retryAt: null,
          nextRunAt: Date.parse('2026-12-20T12:00:00Z'), canRun: true, autoUpdate: false,
        }],
        latest: { pluginCatalogCheck: {
          id: 'run-1', taskId: 'pluginCatalogCheck', source: 'manual', retryOf: null,
          startedAt, finishedAt: startedAt + 1000, durationMs: 1000, status: 'completed',
          refreshed: 1, skipped: 1, failed: 0, total: 2, error: null, metadata: null,
        } },
        records: { items: [], total: 0, offset: 0, limit: 1 },
        retentionDays: 30, maxRecords: 100,
      } } });
      return;
    }
    if (request.method() === 'POST' && path === '/api/maintenance/run/pluginCatalogCheck') {
      await route.fulfill({ json: { success: true, data: {
        id: 'run-2', taskId: 'pluginCatalogCheck', source: 'manual', retryOf: null,
        startedAt: startedAt + 2000, finishedAt: startedAt + 3000, durationMs: 1000,
        status: 'completed', refreshed: 1, skipped: 1, failed: 0, total: 2, error: null,
        metadata: null, results: [],
      } } });
      return;
    }
    await route.fulfill({ status: 404, json: { success: false, error: 'unmocked maintenance endpoint' } });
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
  await expect(panel.getByText('自动执行：已启用')).toBeVisible();
  await expect(panel.getByText(/每 360 分钟/)).toBeVisible();
  await expect(panel.getByText(/最近一次检查/)).toBeVisible();
  await expect(panel.locator('time[datetime="2026-12-20T06:30:00.000Z"]').first()).toBeVisible();
  await expect(panel.getByText('自动升级：未启用（当前版本仅检查并报告可更新，不自动升级插件）')).toBeVisible();
  await expect(panel.getByText(/尚未接入/)).toHaveCount(0);
  expect(overviewReads).toBeGreaterThan(0);
  expect(reads).toBe(0);
  expect(writes).toEqual([]);
  await panel.getByRole('button', { name: '读取已保存的目录快照' }).click();
  await expect(panel.getByText('2026-12-20 00:12:09 UTC', { exact: true })).toBeVisible();
  await expect(panel.getByText(/此快照来自旧的来源配置/)).toBeVisible();
  expect(reads).toBe(1);
  expect(writes).toEqual([]);
  await panel.getByRole('button', { name: '立即执行插件目录检查' }).click();
  await expect(panel.getByText('插件目录检查已完成')).toBeVisible();
  expect(writes).toEqual(['POST /api/maintenance/run/pluginCatalogCheck']);
});
