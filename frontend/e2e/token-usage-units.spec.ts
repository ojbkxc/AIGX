import { expect, loginAsUser, test } from './fixtures';

test('customer usage shows millions and hundred millions alongside actual counts', async ({ page }) => {
  await loginAsUser(page);
  await page.route('**/api/dashboard/report/overview?*', (route) => {
    const days = new URL(route.request().url()).searchParams.get('days');
    const usage = days === '1' ? 2_500_003 : 120_000_007;
    return route.fulfill({ json: { success: true, data: {
      total_requests: 1030, total_cost: 29, input_tokens: usage - 3, output_tokens: 3,
    } } });
  });
  await page.goto('/');
  const usage = page.getByRole('region', { name: '我的用量' });
  await expect(usage.getByText('2.5百万', { exact: true })).toBeVisible();
  await expect(usage.getByText('2,500,003', { exact: true })).toBeVisible();
  await expect(usage.getByText('1,030', { exact: true })).toBeVisible();
  await usage.getByRole('tab', { name: '近 7 日' }).click();
  await expect(usage.getByText('1.2亿', { exact: true })).toBeVisible();
  await expect(usage.getByText('120,000,007', { exact: true })).toBeVisible();
});

test('log summaries abbreviate both counts but the request details retain the original counts', async ({ page }) => {
  await loginAsUser(page);
  await page.route('**/api/logs/requests?*', (route) => route.fulfill({
    json: { success: true, total: 1, data: [
      { id: 'token-number-example', model: 'token-usage-example', input_tokens: 2_500_003, output_tokens: 120_000_007, status_code: 200 },
    ] },
  }));
  await page.goto('/logs');
  const row = page.getByRole('row').filter({ hasText: 'token-usage-example' });
  await expect(row.getByText('2.5百万', { exact: true })).toBeVisible();
  await expect(row.getByText('1.2亿', { exact: true })).toBeVisible();
  const csv = page.getByRole('button', { name: '导出 CSV' });
  const json = page.getByRole('button', { name: '导出 JSON' });
  await expect(csv).toBeEnabled();
  await expect(json).toBeEnabled();
  await page.getByRole('textbox', { name: '模型', exact: true }).fill('token-usage-example');
  await expect(csv).toBeDisabled();
  await expect(json).toBeDisabled();
  await expect(csv).toHaveAccessibleDescription('先点击「查询」应用筛选，再导出日志。');
  await page.getByRole('button', { name: '查询', exact: true }).click();
  await expect(csv).toBeEnabled();
  await expect(json).toBeEnabled();
  await row.click();
  const detail = page.locator('.ui-drawer-panel');
  await expect(detail.getByText('2,500,003', { exact: true })).toBeVisible();
  await expect(detail.getByText('120,000,007', { exact: true })).toBeVisible();
});
