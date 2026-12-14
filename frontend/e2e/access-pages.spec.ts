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

test('Tab moves from username to password and keeps recovery keyboard accessible', async ({ page }) => {
  await page.goto('/login');
  const username = page.getByLabel('邮箱 / 用户名', { exact: true });
  const password = page.getByLabel('密码', { exact: true });
  const draft = 'visitor@example.test';
  await username.fill(draft);

  await page.keyboard.press('Tab');
  await expect(password).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(username).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(password).toBeFocused();

  await page.keyboard.press('Tab');
  const reveal = page.getByRole('button', { name: '显示密码', exact: true });
  await expect(reveal).toBeFocused();
  await page.keyboard.press('Space');
  await expect(password).toHaveAttribute('type', 'text');
  await expect(page.getByRole('button', { name: '隐藏密码', exact: true })).toBeFocused();
  await page.keyboard.press('Space');
  await expect(password).toHaveAttribute('type', 'password');

  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '忘记密码？', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  const recovery = page.getByRole('dialog', { name: '忘记密码', exact: true });
  await expect(recovery).toBeVisible();
  await expect(recovery.getByLabel('邮箱', { exact: true })).toHaveValue(draft);
});

test('only verified third-party sign-ins appear, ahead of the email form', async ({ page }) => {
  await page.route('**/api/auth/oauth/providers', (route) => route.fulfill({
    json: { success: true, data: { google: { enabled: true }, github: { enabled: true }, linuxdo: { enabled: false } } },
  }));
  await page.route('**/api/auth/google', (route) => route.fulfill({ body: 'local redirect fixture' }));
  await page.goto('/login');
  const providers = page.getByRole('group', { name: '第三方登录' });
  const google = providers.getByRole('button', { name: '使用 Google 账号继续', exact: true });
  await expect(google).toBeVisible();
  await expect(google).toHaveCSS('min-height', '52px');
  await expect(providers.getByRole('button', { name: '使用 GitHub 账号继续', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /LinuxDO/ })).toHaveCount(0);
  const email = page.getByRole('textbox', { name: '邮箱 / 用户名' });
  await expect(email).toBeVisible();
  expect((await google.boundingBox())!.y).toBeLessThan((await email.boundingBox())!.y);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  await Promise.all([page.waitForURL('**/api/auth/google'), google.click()]);
});

test('provider discovery failure leaves the password form and policy links usable', async ({ page }) => {
  await page.route('**/api/auth/oauth/providers', (route) => route.fulfill({ status: 503 }));
  await page.goto('/login');
  await expect(page.getByRole('textbox', { name: '邮箱 / 用户名' })).toBeVisible();
  await expect(page.getByRole('group', { name: '第三方登录' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '使用条款' })).toBeVisible();
});
