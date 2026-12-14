import { type Page } from '@playwright/test';
import { test, expect, loginAsAdmin } from './fixtures';

async function openLogs(page: Page): Promise<void> {
  await loginAsAdmin(page);
  const rows = [
    { id: 'request-hidden', model: 'hidden-model', key_id: 'key-1111', status_code: 200 },
    { id: 'request-visible', model: 'visible-model', key_id: 'key-2222', status_code: 200 },
  ];
  await page.route('**/api/logs/requests?*', (route) => {
    const suffix = new URL(route.request().url()).searchParams.get('key_suffix');
    const data = suffix ? rows.filter((row) => row.key_id.endsWith(suffix)) : rows;
    return route.fulfill({ json: { success: true, total: data.length, data } });
  });
  await page.goto('/logs');
  await expect(page.getByRole('row').filter({ hasText: 'hidden-model' })).toBeVisible();
}

async function filterByKeyTail(page: Page): Promise<void> {
  const disclosure = page.getByRole('button', { name: '筛选', exact: true });
  if (await disclosure.getAttribute('aria-expanded') === 'false') await disclosure.click();
  await page.getByRole('textbox', { name: '命中 Key 尾号' }).fill('2222');
  await page.getByRole('button', { name: '查询', exact: true }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.locator('tbody tr').first()).toContainText('visible-model');
}

test('按 Key 尾号筛选后，键盘打开实际高亮的日志', async ({ page }) => {
  await openLogs(page);
  await filterByKeyTail(page);
  await page.locator('body').evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('tbody .kbd-active')).toContainText('visible-model');
  await page.keyboard.press('Enter');
  await expect(page.locator('.ui-drawer-panel')).toContainText('request-visible');
  await expect(page.locator('.ui-drawer-panel')).not.toContainText('request-hidden');
});

test('筛选隐藏的已选日志不再保留为批量操作对象', async ({ page }) => {
  await openLogs(page);
  const hiddenRow = page.getByRole('row').filter({ hasText: 'hidden-model' });
  await hiddenRow.getByRole('checkbox', { name: '选择该行' }).check();
  const deleteSelected = page.getByRole('button', { name: /删除选中/ });
  await expect(deleteSelected).toBeEnabled();

  await filterByKeyTail(page);
  await expect(deleteSelected).toBeDisabled();
  await expect(page.getByRole('checkbox', { name: '选择该行' })).not.toBeChecked();
});

test('同一条日志在自动刷新后不再匹配时，取消其勾选', async ({ page }) => {
  await page.clock.install();
  await page.route('**/api/scheduled-tasks', (route) => route.fulfill({
    json: { success: true, data: { tasks: [{ id: 'requestsAutoRefresh', enabled: true, interval: 5,
      label: '请求日志刷新', unit: 'seconds', min: 5, max: 60, defaultInterval: 5 }] } },
  }));
  await openLogs(page);
  await filterByKeyTail(page);
  await expect(page.getByRole('switch', { name: '页面自动刷新' })).toBeChecked();
  await page.getByRole('checkbox', { name: '选择该行' }).check();
  const deleteSelected = page.getByRole('button', { name: /删除选中/ });
  await expect(deleteSelected).toBeEnabled();

  await page.route('**/api/logs/requests?*', (route) => route.fulfill({
    json: { success: true, total: 0, data: [] },
  }));
  await page.clock.runFor(5_100);
  await expect(page.locator('tbody tr')).toHaveCount(0);
  await expect(deleteSelected).toBeDisabled();
});

test('浏览器组合键不会抢占日志表格导航', async ({ page }) => {
  await openLogs(page);
  const dispatched = await page.locator('body').evaluate((body) => body.dispatchEvent(new KeyboardEvent(
    'keydown', { key: 'j', ctrlKey: true, bubbles: true, cancelable: true },
  )));
  expect(dispatched).toBe(true);
  await expect(page.locator('tbody .kbd-active')).toHaveCount(0);
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('tbody .kbd-active')).toContainText('hidden-model');
  await page.keyboard.press('Enter');
  await expect(page.locator('.ui-drawer-panel')).toContainText('request-hidden');
});
