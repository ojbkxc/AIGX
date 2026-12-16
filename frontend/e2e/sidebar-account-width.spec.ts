import { expect, loginAsAdmin, loginAsUser, test } from './fixtures';
import type { Locator } from '@playwright/test';

async function assertCompactMenu(menu: Locator) {
  const layout = await menu.evaluate((node) => {
    const bounds = node.getBoundingClientRect();
    const labels = [...node.querySelectorAll('button > span')].map((label) => label.getBoundingClientRect());
    return {
      width: bounds.width,
      trailingSpace: bounds.right - Math.max(...labels.map((label) => label.right)),
      labelsFit: labels.length > 0 && labels.every((label) => label.left >= bounds.left && label.right < bounds.right),
      horizontalOverflow: node.scrollWidth > node.clientWidth,
    };
  });
  expect(layout.width).toBeLessThanOrEqual(184);
  expect(layout.trailingSpace).toBeGreaterThanOrEqual(8);
  expect(layout.trailingSpace).toBeLessThanOrEqual(38);
  expect(layout.labelsFit).toBe(true);
  expect(layout.horizontalOverflow).toBe(false);
}

for (const [width, height] of [[320, 700], [390, 844], [667, 360]] as const) {
  test(`mobile account menu fits its labels inside the viewport at ${width}×${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await loginAsUser(page);
    await page.goto('/');
    const hamburger = page.getByRole('button', { name: '打开菜单', exact: true });
    await hamburger.click();
    const drawer = page.getByRole('dialog', { name: '导航菜单' });
    const firstLink = drawer.locator('.sidebar-main-links .nav-item').first();
    expect((await firstLink.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    const trigger = drawer.getByRole('button', { name: '账户菜单' });
    const before = (await drawer.boundingBox())!;
    await trigger.click();
    const menu = drawer.locator('.sidebar-user-menu');
    await expect(menu).toBeVisible();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expect(trigger).toHaveAttribute('aria-controls', (await menu.getAttribute('id'))!);
    const bounds = (await menu.boundingBox())!;
    const drawerAfter = (await drawer.boundingBox())!;
    expect(drawerAfter.width).toBeCloseTo(before.width);
    await assertCompactMenu(menu);
    expect(bounds.width).toBeLessThan(drawerAfter.width);
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width - 8);
    expect(bounds.y).toBeGreaterThanOrEqual(0);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(height);
    const language = menu.getByRole('button', { name: '简体中文. 切换语言: English' });
    await expect(language).toHaveText(/简体中文/);
    expect((await language.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    await language.focus();
    await expect(language).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(drawer).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(hamburger).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test('desktop account menu keeps its compact anchored position', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await loginAsUser(page);
  await page.goto('/');
  const links = page.locator('.sidebar-aside:not(.sidebar-aside-drawer) .sidebar-nav-group').first().getByRole('link');
  const first = (await links.nth(0).boundingBox())!;
  const second = (await links.nth(1).boundingBox())!;
  expect(first.height).toBeGreaterThanOrEqual(30);
  expect(first.height).toBeLessThanOrEqual(34);
  expect(second.y - first.y - first.height).toBeLessThanOrEqual(2);
  const trigger = page.getByRole('button', { name: '账户菜单' });
  await trigger.click();
  const menu = page.locator('.sidebar-user-menu').filter({ visible: true });
  await expect(menu).toBeVisible();
  const profile = (await menu.getByRole('button', { name: '个人中心' }).boundingBox())!;
  expect(profile.height).toBeGreaterThanOrEqual(30);
  expect(profile.height).toBeLessThanOrEqual(32);
  await assertCompactMenu(menu);
  expect((await menu.boundingBox())!.y).toBeLessThan((await trigger.boundingBox())!.y);
});

test('collapsed desktop avatar uses the same compact menu and remains clickable', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await loginAsUser(page);
  await page.goto('/');
  await page.locator('.sidebar-collapse-btn').click();
  const trigger = page.getByRole('button', { name: '账户菜单', exact: true });
  await trigger.click();
  const menu = page.locator('.sidebar-aside-collapsed .sidebar-user-menu');
  await expect(menu).toBeVisible();
  await assertCompactMenu(menu);
  expect((await menu.boundingBox())!.x).toBeGreaterThan((await trigger.boundingBox())!.x);
  await menu.getByRole('button', { name: '个人中心' }).click();
  await expect(page).toHaveURL(/\/profile$/);
});

test('avatar language switches on one action, preserves context and persists on reload', async ({ page, isMobile }) => {
  await loginAsAdmin(page, { language: null });
  await page.addInitScript(() => {
    if (!localStorage.getItem('i18n_lang')) localStorage.setItem('i18n_lang', 'zh');
  });
  await page.goto('/profile');
  async function openAvatar(name: string) {
    if (isMobile) await page.locator('.mobile-menu-btn').click();
    const trigger = page.getByRole('button', { name, exact: true });
    await trigger.click();
    return page.locator('.sidebar-user-menu').filter({ visible: true });
  }

  const menu = await openAvatar('账户菜单');
  const language = menu.getByRole('button', { name: '简体中文. 切换语言: English' });
  await expect(menu.getByRole('combobox')).toHaveCount(0);
  if (isMobile) await language.click();
  else await language.press('Enter');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  const englishLanguage = menu.getByRole('button', { name: /^English\. / });
  await expect(englishLanguage).toBeVisible();
  await assertCompactMenu(menu);
  if (!isMobile) await expect(englishLanguage).toBeFocused();
  await expect(page).toHaveURL(/\/profile$/);

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  const translatedMenu = await openAvatar('Account menu');
  await translatedMenu.getByRole('button', { name: /^English\. / }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await expect(translatedMenu.getByRole('button', { name: '简体中文. 切换语言: English' })).toBeVisible();
});

for (const theme of ['light', 'dark'] as const) {
  test(`one avatar check-in row uses high contrast in ${theme} and opens details when grey`, async ({ page, isMobile }) => {
    await loginAsUser(page);
    await page.addInitScript(mode => localStorage.setItem('theme', mode), theme);
    let claims = 0;
    await page.route(/\/api\/checkin(?:\?|$)/, async route => {
      if (route.request().method() === 'POST') {
        claims++;
        await route.fulfill({ json: { success: true, data: { quota_awarded: 100 } } });
      } else {
        await route.fulfill({ json: { success: true, data: { enabled: true, checked_today: claims > 0, completed_calls: 3, required_calls: 3, eligible: true } } });
      }
    });
    await page.goto('/');
    if (isMobile) await page.getByRole('button', { name: '打开菜单', exact: true }).click();
    await page.getByRole('button', { name: '账户菜单', exact: true }).click();
    const menu = page.locator('.sidebar-user-menu').filter({ visible: true });
    const row = menu.getByRole('button', { name: '每日签到', exact: true });
    await expect(row).toHaveAttribute('data-eligible', 'true');
    await expect(row).toHaveCSS('background-color', theme === 'light' ? 'rgb(33, 33, 33)' : 'rgb(243, 243, 243)');
    await expect(row).toHaveCSS('color', theme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(23, 23, 23)');
    if (isMobile) expect((await row.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    await expect(menu.getByRole('button', { name: '立即签到' })).toHaveCount(0);
    await row.focus();
    await page.keyboard.press('Enter');
    await expect(row).toHaveAttribute('data-eligible', 'false');
    await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(row).toBeFocused();
    expect(claims).toBe(1);
    await row.click();
    await expect(page).toHaveURL(/\/profile\?section=checkin$/);
    expect(claims).toBe(1);
  });
}
