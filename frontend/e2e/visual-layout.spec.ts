import { expect, loginAsAdmin, test } from './fixtures';

test('登录方式支持键盘切换，重置密码弹窗能返回原表单', async ({ page }) => {
  await page.goto('/login');
  const passwordTab = page.locator('#login-tab-password');
  const codeTab = page.locator('#login-tab-code');
  await passwordTab.press('ArrowRight');
  await expect(codeTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#login-code')).toBeVisible();
  await codeTab.press('Home');
  await expect(passwordTab).toHaveAttribute('aria-selected', 'true');
  await page.locator('.login-forgot-btn').click();
  await expect(page.locator('#forgot-email')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#forgot-email')).not.toBeVisible();
  await expect(page.locator('#password')).toBeVisible();
});

test('侧栏账户菜单可操作且未被收起的边栏裁掉', async ({ page, isMobile }) => {
  await loginAsAdmin(page);
  await page.goto('/');
  if (isMobile) {
    await page.locator('.mobile-menu-btn').click();
  } else {
    await page.locator('.sidebar-collapse-btn').click();
    await expect(page.locator('.sidebar-aside-collapsed')).toBeVisible();
  }
  const sidebar = page.locator(isMobile ? '.sidebar-aside-drawer' : '.sidebar-desktop');
  await sidebar.locator('.sidebar-user-btn').click();
  // trial 同时检查按钮中心是否能接收鼠标或触摸，不触发实际的退出登录。
  await sidebar.locator('.sidebar-user-menu-danger').click({ trial: true });
  const before = await page.evaluate(() => localStorage.getItem('theme'));
  await sidebar.locator('.sidebar-user-menu button').first().click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('theme'))).not.toEqual(before);
});

test('管理员聊天输入区和常驻状态行同时完整可见', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/chat');
  const composer = page.locator('.asst-composer');
  await expect(composer).toBeInViewport({ ratio: 1 });
  const status = await page.locator('.statusline').boundingBox();
  const area = await composer.boundingBox();
  expect(area!.y + area!.height).toBeLessThanOrEqual(status!.y);
  expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(1);
});

test('报表的自定义日期控件与统计卡片适配当前宽度', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/');
  await page.locator('.range-switcher-btn').last().click();
  await expect(page.locator('.range-custom-inputs input').last()).toBeInViewport();
  await expect(page.locator('.report-overview .stat-card')).toHaveCount(6);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});

test('从链接直达外观设置时，选中项可见，切换主题后导航菜单同步', async ({ page }) => {
  await loginAsAdmin(page);
  await page.addInitScript(() => {
    localStorage.setItem('i18n_lang', 'en');
    localStorage.setItem('theme', 'light');
  });
  await page.goto('/settings?tab=display');
  const active = page.locator('.settings-nav-item[aria-current="page"]');
  await expect(active).toHaveText('Appearance');
  await expect(active).toBeInViewport({ ratio: 1 });
  await page.getByRole('radio', { name: /Dark mode/ }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  if (await page.locator('.mobile-menu-btn').isVisible()) {
    await page.locator('.mobile-menu-btn').click();
  }
  await page.locator('.sidebar-user-btn:visible').click();
  await expect(page.locator('.sidebar-user-menu-hint').first()).toHaveText('Dark mode');
});
