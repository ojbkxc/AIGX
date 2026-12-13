import { test, expect, loginAsAdmin } from './fixtures';

test('limit settings require a readable baseline and retain edits for a retry', async ({ page }) => {
  await loginAsAdmin(page);
  const patches: unknown[] = [];
  let canRead = false;
  await page.route('**/api/limits', async (route) => {
    if (route.request().method() === 'PUT') {
      patches.push(route.request().postDataJSON());
      return patches.length === 1
        ? route.fulfill({ status: 503, json: { error: 'test save failure' } })
        : route.fulfill({ json: { success: true } });
    }
    return canRead
      ? route.fulfill({ json: { success: true, data: { daily_limit: 100, monthly_limit: 200, threshold: 0.8, max_request_body_mb: 25 } } })
      : route.fulfill({ status: 503, json: { error: 'test load failure' } });
  });
  await page.goto('/settings?tab=general');
  const box = page.locator('#settings-sec-limits');
  const daily = box.getByLabel('每日 Token 限额');
  const save = box.getByRole('button', { name: '保存更改' });
  await expect(save).toBeDisabled();
  await expect(daily).toBeDisabled();
  canRead = true;
  await page.getByRole('button', { name: '重新读取', exact: true }).click();
  await expect(daily).toHaveValue('100');
  await expect(save).toBeDisabled();
  await daily.fill('150');
  await save.click();
  await expect(box.getByRole('alert')).toHaveText('保存失败，草稿已保留');
  await expect(daily).toHaveValue('150');
  await save.click();
  await expect(box.getByRole('status')).toHaveText('设置更新成功');
  await expect(save).toBeDisabled();
  expect(patches).toEqual([{ daily_limit: 150 }, { daily_limit: 150 }]);
});
