import { expect, test } from './fixtures';

test('anonymous legal links open separately and keep the sign-in draft', async ({ page }) => {
  await page.goto('/login');
  await expect(page.getByRole('heading', { name: '欢迎回来' })).toBeVisible();
  const login = page.getByRole('textbox', { name: '邮箱 / 用户名' });
  await login.fill('visitor@example.test');

  for (const [label, path] of [['使用条款', '/terms'], ['隐私政策', '/privacy']] as const) {
    const link = page.getByRole('link', { name: label, exact: true });
    await expect(link).toHaveAttribute('href', path);
    const [policy] = await Promise.all([page.waitForEvent('popup'), link.click()]);
    await expect(policy).toHaveURL(new RegExp(`${path}$`));
    await expect(policy.getByRole('heading', { name: label, exact: true })).toBeVisible();
    await policy.close();
    await expect(login).toHaveValue('visitor@example.test');
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});

test('registration hides optional details by default and keeps an invitation prefill', async ({ page }) => {
  await page.route('**/api/auth/register/options', route => route.fulfill({
    json: { success: true, data: { register_enabled: true, email_whitelist_enable: false, captcha_required: false } },
  }));
  await page.goto('/register');
  const disclosure = page.getByRole('button', { name: '昵称和邀请码（选填）' });
  await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#username')).toBeHidden();
  await expect(page.getByRole('link', { name: '已有账号？立即登录' })).toBeVisible();
  await expect(page.getByRole('link', { name: '使用条款' })).toHaveAttribute('target', '_blank');
  await expect(page.getByRole('link', { name: '隐私政策' })).toHaveAttribute('target', '_blank');
  await disclosure.click();
  await expect(page.getByLabel('昵称（可选）')).toBeVisible();
  await page.goto('/register?aff_code=ref-fixture');
  await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByLabel('邀请码（可选）')).toHaveValue('ref-fixture');
});
