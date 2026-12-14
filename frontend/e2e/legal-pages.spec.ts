import { expect, test } from '@playwright/test';

test('terms and privacy are readable and cross-linked without a login', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('i18n_lang', 'zh'));
  await page.goto('/privacy');
  await expect(page).toHaveURL(/\/privacy$/);
  await expect(page.getByRole('heading', { level: 1, name: '隐私政策' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '模型请求与日志' })).toBeVisible();
  await page.getByRole('link', { name: '使用条款' }).click();
  await expect(page).toHaveURL(/\/terms$/);
  await expect(page.getByRole('heading', { level: 1, name: '使用条款' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '充值、套餐和用量' })).toBeVisible();
  await expect(page.getByRole('link', { name: '返回登录' })).toHaveAttribute('href', '/login');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
});
