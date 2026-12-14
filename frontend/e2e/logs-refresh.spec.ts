import { type Page } from '@playwright/test';
import { test, expect, loginAsAdmin } from './fixtures';

const logsUrl = '**/api/logs/requests?*';
const rows = { success: true, data: [{ id: 'fresh-log', model: 'gateway-update', status_code: 200 }], total: 1 };

async function withPolling(page: Page): Promise<void> {
  await loginAsAdmin(page);
  await page.clock.install();
  await page.route('**/api/scheduled-tasks', (route) => route.fulfill({
    json: { success: true, data: { tasks: [{ id: 'requestsAutoRefresh', enabled: true, interval: 5,
      label: '请求日志刷新', unit: 'seconds', min: 5, max: 60, defaultInterval: 5 }] } },
  }));
}

test('后台刷新等待前台查询完成，再继续更新列表', async ({ page }) => {
  await withPolling(page);
  let loads = 0;
  let release = (): void => {};
  const foreground = new Promise<void>((resolve) => { release = resolve; });
  await page.route(logsUrl, async (route) => {
    const request = ++loads;
    if (request === 1) await foreground;
    await route.fulfill({ json: { ...rows, data: [{ ...rows.data[0], model: request === 1 ? 'foreground-result' : 'gateway-update' }] } });
  });

  try {
    await page.goto('/logs');
    await expect(page.getByRole('switch', { name: '页面自动刷新' })).toBeChecked();
    await expect.poll(() => loads).toBe(1);
    await page.clock.runFor(5_100);
    expect(loads).toBe(1);
  } finally {
    release();
  }
  await expect(page.getByText('foreground-result', { exact: true })).toBeVisible();

  await page.clock.runFor(5_000);
  await expect(page.getByText('gateway-update', { exact: true })).toBeVisible();
  expect(loads).toBe(2);
});

test('后台查询恢复成功后，清除先前的查询错误', async ({ page }) => {
  await withPolling(page);
  let loads = 0;
  await page.route(logsUrl, (route) => {
    const request = ++loads;
    return request === 1
      ? route.fulfill({ status: 400, json: { error: { message: '日志暂不可用' } } })
      : route.fulfill({ json: rows });
  });
  await page.goto('/logs');
  await expect(page.getByRole('switch', { name: '页面自动刷新' })).toBeChecked();
  await expect(page.getByText('日志加载失败，请重试')).toBeVisible();

  await page.clock.runFor(5_100);
  await expect(page.getByText('gateway-update', { exact: true })).toBeVisible();
  await expect(page.locator('.error-message')).toHaveCount(0);
});

test('换筛选时取消旧的读取并只显示新结果', async ({ page }) => {
  await loginAsAdmin(page);
  let release = (): void => {};
  let oldPending = false;
  const previous = new Promise<void>((resolve) => { release = resolve; });
  const canceled = page.waitForEvent('requestfailed', {
    predicate: (request) => request.url().includes('/api/logs/requests?')
      && !new URL(request.url()).searchParams.has('key_suffix')
      && (request.failure()?.errorText ?? '').includes('ABORTED'),
  });
  await page.route(logsUrl, async (route) => {
    if (new URL(route.request().url()).searchParams.get('key_suffix') === '2222') {
      await route.fulfill({ json: rows });
      return;
    }
    oldPending = true;
    await previous;
    await route.fulfill({ json: { success: true, data: [], total: 0 } }).catch(() => {});
  });
  try {
    await page.goto('/logs');
    await expect.poll(() => oldPending).toBe(true);
    const disclosure = page.getByRole('button', { name: '筛选', exact: true });
    if (await disclosure.getAttribute('aria-expanded') === 'false') await disclosure.click();
    await page.getByRole('textbox', { name: '命中 Key 尾号' }).fill('2222');
    await page.getByRole('button', { name: '查询', exact: true }).click();
    await canceled;
    await expect(page.getByText('gateway-update', { exact: true })).toBeVisible();
  } finally {
    release();
  }
  await expect(page.getByText('gateway-update', { exact: true })).toBeVisible();
});
