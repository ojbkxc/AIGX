import { expect, loginAsAdmin, test } from './fixtures';

test('新建用户组时显式选择模型权限范围', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/products?tab=billing');
  await page.getByRole('button', { name: '+ 新建分组' }).click();
  const dialog = page.getByRole('dialog', { name: '新建分组' });
  await expect(dialog.getByRole('radio', { name: '允许全部模型' })).toBeChecked();
  await dialog.getByPlaceholder('例如：vip').fill('group-model-permissions');
  await dialog.getByRole('radio', { name: '仅允许所选模型' }).check();
  await dialog.getByRole('button', { name: '保存' }).click();
  await expect(dialog.getByText('请至少选择一个模型，或明确选择允许全部模型。')).toBeVisible();
  await dialog.getByRole('combobox').fill('glm-4.7');
  await dialog.getByRole('option', { name: 'glm-4.7-flash' }).click();
  await expect(dialog.getByRole('button', { name: '移除 glm-4.7-flash' })).toBeVisible();
  await expect(dialog.getByRole('radio', { name: '仅允许所选模型' })).toBeChecked();
});
