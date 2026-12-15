import { expect, loginAsAdmin, test } from './fixtures';

test('administrator can independently publish policies and keeps unpublished draft text', async ({ page }) => {
  await loginAsAdmin(page);
  let stored = { terms_enabled: true, privacy_enabled: true, terms_text: '', privacy_text: '' };
  await page.route('**/api/legal-settings', async (route) => {
    if (route.request().method() === 'PUT') stored = route.request().postDataJSON();
    await route.fulfill({ json: { success: true, data: stored } });
  });
  await page.goto('/settings?tab=general&section=settings-sec-legal');
  const panel = page.locator('#settings-sec-legal');
  await expect(panel.getByRole('heading', { name: '公开条款和隐私政策' })).toBeVisible();
  await panel.getByRole('textbox', { name: '隐私政策正文' }).fill('仅管理员可见，重新公开时仍会保留。');
  await panel.getByRole('switch', { name: '公开隐私政策' }).click();
  await expect(panel.getByRole('link', { name: '查看已公开的隐私政策' })).toBeVisible();
  await panel.getByRole('button', { name: '保存更改' }).click();
  await expect(panel.getByRole('status')).toHaveText('设置更新成功');
  await expect(panel.getByRole('link', { name: '查看已公开的隐私政策' })).toHaveCount(0);
  await expect(panel.getByRole('link', { name: '查看已公开的使用条款' })).toBeVisible();
  await page.reload();
  await expect(panel.getByRole('switch', { name: '公开隐私政策' })).toHaveAttribute('aria-checked', 'false');
  await expect(panel.getByRole('textbox', { name: '隐私政策正文' })).toHaveValue('仅管理员可见，重新公开时仍会保留。');
});

test('administrator can set and clear the operator location without rewriting documents', async ({ page }) => {
  await loginAsAdmin(page);
  const original = { terms_enabled: true, privacy_enabled: false, terms_text: 'Terms baseline',
    privacy_text: 'Privacy draft', operator_location: '' };
  let stored = original;
  await page.route('**/api/legal-settings', async (route) => {
    if (route.request().method() === 'PUT') stored = route.request().postDataJSON();
    await route.fulfill({ json: { success: true, data: stored } });
  });
  await page.goto('/settings?tab=general&section=settings-sec-legal');
  const panel = page.locator('#settings-sec-legal');
  const select = panel.getByLabel('运营方所在地', { exact: true });
  await expect(select).toHaveValue('');
  await select.selectOption('singapore');
  await panel.getByRole('button', { name: '保存更改' }).click();
  await expect(panel.getByRole('status')).toHaveText('设置更新成功');
  expect(stored).toEqual({ ...original, operator_location: 'singapore' });
  await page.reload();
  await expect(select).toHaveValue('singapore');
  await select.selectOption('');
  await panel.getByRole('button', { name: '保存更改' }).click();
  await expect(panel.getByRole('status')).toHaveText('设置更新成功');
  expect(stored).toEqual(original);
});
