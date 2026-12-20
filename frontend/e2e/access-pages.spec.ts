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
  const forgot = page.getByRole('button', { name: '忘记密码？', exact: true });
  await expect(forgot).toBeVisible();
  const labelBox = (await page.locator('label[for="password"]').boundingBox())!;
  const forgotBox = (await forgot.boundingBox())!;
  const inputBox = (await password.boundingBox())!;
  expect(forgotBox.x).toBeGreaterThan(labelBox.x + labelBox.width);
  expect(labelBox.y + labelBox.height / 2).toBeCloseTo(forgotBox.y + forgotBox.height / 2, 0);
  expect(forgotBox.y + forgotBox.height).toBeLessThanOrEqual(inputBox.y + 1);
  expect(forgotBox.x + forgotBox.width).toBeCloseTo(inputBox.x + inputBox.width, 0);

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
  await expect(forgot).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  const recovery = page.getByRole('dialog', { name: '忘记密码', exact: true });
  await expect(recovery).toBeVisible();
  await expect(recovery.getByLabel('邮箱', { exact: true })).toHaveValue(draft);
});

test('verified third-party sign-ins are compact secondary actions below the primary form', async ({ page, isMobile }) => {
  await page.route('**/api/auth/oauth/providers', (route) => route.fulfill({
    json: { success: true, data: { google: { enabled: true }, github: { enabled: true }, linuxdo: { enabled: false } } },
  }));
  await page.route('**/api/auth/google', (route) => route.fulfill({ body: 'local redirect fixture' }));
  await page.goto('/login');
  const providers = page.getByRole('group', { name: '第三方登录' });
  const google = providers.getByRole('button', { name: '使用 Google 账号继续', exact: true });
  await expect(google).toBeVisible();
  await expect(google).toHaveCSS('min-height', isMobile ? '44px' : '40px');
  await expect(providers.getByRole('button', { name: '使用 GitHub 账号继续', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /LinuxDO/ })).toHaveCount(0);
  const email = page.getByRole('textbox', { name: '邮箱 / 用户名' });
  await expect(email).toBeVisible();
  const submit = page.getByRole('button', { name: '登录', exact: true });
  const primary = (await submit.boundingBox())!;
  const secondary = (await google.boundingBox())!;
  expect(secondary.y).toBeGreaterThan(primary.y + primary.height);
  expect(secondary.height).toBeLessThan(primary.height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  await Promise.all([page.waitForURL('**/api/auth/google'), google.click()]);
});

test('login fits a short desktop viewport without clipping actions or legal links', async ({ page, isMobile }) => {
  if (!isMobile) await page.setViewportSize({ width: 1024, height: 600 });
  await page.goto('/login');
  const password = page.getByLabel('密码', { exact: true });
  const submit = page.getByRole('button', { name: '登录', exact: true });
  const providers = page.getByRole('group', { name: '第三方登录' });
  const register = page.getByRole('link', { name: '还没有账号？立即注册', exact: true });
  const privacy = page.getByRole('link', { name: '隐私政策', exact: true });
  await expect(providers.getByRole('button')).toHaveCount(3);
  const circleSize = isMobile ? '44px' : '40px';
  for (const provider of await providers.getByRole('button').all()) {
    await expect(provider).toHaveCSS('width', circleSize);
    await expect(provider).toHaveCSS('height', circleSize);
    await expect(provider.locator('svg')).toHaveCSS('width', '24px');
    await expect(provider.locator('svg')).toHaveCSS('height', '24px');
  }
  await expect(password).toBeInViewport({ ratio: 1 });
  await expect(submit).toBeInViewport({ ratio: 1 });

  if (isMobile) {
    await expect(password).toHaveCSS('min-height', '52px');
    return;
  }

  await expect(providers).toBeInViewport({ ratio: 1 });
  const providerButtons = await providers.getByRole('button').all();
  const [first, second, third] = await Promise.all(providerButtons.map(button => button.boundingBox()));
  if (!first || !second || !third) throw new Error('Expected three visible sign-in providers');
  expect(second.y).toBeCloseTo(first.y, 0);
  expect(third.y).toBeCloseTo(second.y, 0);
  expect(second.x).toBeGreaterThan(first.x + first.width);
  expect(third.x).toBeGreaterThan(second.x + second.width);
  await expect(register).toBeInViewport({ ratio: 1 });
  await expect(privacy).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(601);

  await page.setViewportSize({ width: 1366, height: 768 });
  await expect(privacy).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(769);

  await page.setViewportSize({ width: 1366, height: 900 });
  await expect(password).toHaveCSS('min-height', '52px');

  await page.setViewportSize({ width: 1024, height: 430 });
  await privacy.scrollIntoViewIfNeeded();
  await expect(privacy).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1024);
});

test('provider discovery failure leaves the password form and policy links usable', async ({ page }) => {
  await page.route('**/api/auth/oauth/providers', (route) => route.fulfill({ status: 503 }));
  await page.goto('/login');
  await expect(page.getByRole('textbox', { name: '邮箱 / 用户名' })).toBeVisible();
  await expect(page.getByRole('group', { name: '第三方登录' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '使用条款' })).toBeVisible();
});

test('logout immediately clears the session and silently remembers the account', async ({ page, isMobile }) => {
  const email = 'reader@example.test';
  await page.addInitScript((accountEmail) => {
    if (sessionStorage.getItem('test-session-seeded')) return;
    sessionStorage.setItem('test-session-seeded', '1');
    localStorage.setItem('i18n_lang', 'zh');
    localStorage.setItem('email', accountEmail);
    localStorage.setItem('role', 'user');
    localStorage.setItem('token', 'mock-login-session');
    localStorage.setItem('expires_at', String(Date.now() + 3600000));
  }, email);
  let releaseLogout: () => void = () => {};
  const pendingLogout = new Promise<void>((resolve) => { releaseLogout = resolve; });
  let requests = 0;
  let authorization: string | undefined;
  await page.route('**/api/auth/logout', async (route) => {
    requests++;
    authorization = route.request().headers().authorization;
    await pendingLogout;
    await route.fulfill({ status: 401, json: { success: false } });
  });
  await page.goto('/');
  if (isMobile) await page.getByRole('button', { name: '打开菜单', exact: true }).click();
  await page.getByRole('button', { name: '账户菜单', exact: true }).click();
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole('dialog', { name: '退出登录', exact: true })).toHaveCount(0);
  await expect.poll(() => requests).toBe(1);
  expect(authorization).toBe('Bearer mock-login-session');
  expect(await page.evaluate(() =>
    ['token', 'email', 'username', 'role', 'expires_at'].map((key) => localStorage.getItem(key)),
  )).toEqual([null, null, null, null, null]);
  const completed = page.waitForResponse('**/api/auth/logout');
  releaseLogout();
  await completed;
  await page.reload();
  const last = page.getByRole('button', { name: /^上次登录的账号 / });
  const input = page.getByRole('textbox', { name: '邮箱 / 用户名' });
  await expect(input).toHaveCount(0);
  await expect(page.getByRole('group', { name: '第三方登录' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '创建账户', exact: true })).toHaveAttribute('href', '/register');
  await expect(last).toContainText('r•••@example.test');
  await expect(last).not.toContainText(email);
  await page.getByRole('button', { name: '登录其他账户', exact: true }).click();
  await expect(input).toHaveValue('');
  await expect(input).toBeFocused();
  await page.getByRole('button', { name: '返回账户选择', exact: true }).click();
  await expect(last).toBeFocused();
  await last.click();
  await expect(input).toHaveValue(email);
  await expect(page.getByLabel('密码', { exact: true })).toBeFocused();
  await expect(page.getByLabel('密码', { exact: true })).toHaveValue('');
  expect(await page.evaluate(() => localStorage.getItem('token'))).toBeNull();
  await page.reload();
  await page.getByRole('button', { name: '移除上次登录的账号', exact: true }).click();
  await expect(input).toBeFocused();
  await page.reload();
  await expect(last).toHaveCount(0);
  await expect(input).toHaveValue('');
});

test('a password reset link is not intercepted by the remembered-account view', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('i18n_lang', 'zh');
    localStorage.setItem('aigx.login.last-account', 'reader@example.test');
  });
  await page.goto('/login?reset_token=mock-password-reset');
  await expect(page.getByRole('dialog', { name: '忘记密码', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '登录其他账户', exact: true })).toHaveCount(0);
});
