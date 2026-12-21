import { expect, loginAsUser, test } from './fixtures';

test('大目录的模型价格支持翻页和跨页搜索', async ({ page }) => {
  await loginAsUser(page);
  const models = Array.from({ length: 500 }, (_, i) => ({
    model_name: 'bench-' + String(i).padStart(3, '0'), vendor: 'Example',
    price_type: 'token', input_price: i + 1, output_price: i + 2,
  }));
  await page.route('**/api/pricing/public', route => route.fulfill({
    json: { success: true, data: { currencies: { CNY: 8 }, user_billing_mode: 'token', models } },
  }));
  await page.goto('/pricing');
  const cards = page.locator('.mpg-card');
  await expect(cards.first()).toBeVisible();
  await expect(cards).toHaveCount(50);
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(cards.first()).toHaveAttribute('data-model', 'bench-050');
  await page.locator('.mpg-search input').fill('bench-499');
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toHaveAttribute('data-model', 'bench-499');
  await page.locator('.mpg-search input').fill('');
  await expect(cards.first()).toHaveAttribute('data-model', 'bench-000');
  await page.getByRole('combobox', { name: '每页条数' }).selectOption('20');
  await expect(cards).toHaveCount(20);
  await page.getByRole('button', { name: '模型列表', exact: true }).click();
  await expect(page.locator('.mpg-table tbody tr')).toHaveCount(20);
  await page.getByRole('button', { name: '末页', exact: true }).click();
  await expect(page.locator('.mpg-table tbody tr').last()).toContainText('bench-499');
});
