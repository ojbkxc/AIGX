import { expect, loginAsAdmin, loginAsUser, test } from './fixtures';

for (const [width, height] of [[320, 700], [390, 844], [667, 360]] as const) {
  test(`mobile account menu stays viewport-sized outside the drawer at ${width}×${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await loginAsUser(page);
    await page.goto('/');
    const hamburger = page.getByRole('button', { name: '打开菜单', exact: true });
    await hamburger.click();
    const drawer = page.getByRole('dialog', { name: '导航菜单' });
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
    expect(bounds.width).toBeGreaterThan(drawerAfter.width + 25);
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width - 8);
    expect(bounds.y).toBeGreaterThanOrEqual(0);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(height);
    const outside = await menu.evaluate((node, dx) => {
      const r = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(dx, r.top + Math.min(20, r.height / 2)));
    }, drawerAfter.x + drawerAfter.width + 12);
    expect(outside).toBe(true);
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
  const trigger = page.getByRole('button', { name: '账户菜单' });
  await trigger.click();
  const menu = page.locator('.sidebar-user-menu').filter({ visible: true });
  await expect(menu).toBeVisible();
  expect((await menu.boundingBox())!.width).toBeLessThan(260);
  expect((await menu.boundingBox())!.y).toBeLessThan((await trigger.boundingBox())!.y);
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
  if (!isMobile) await expect(englishLanguage).toBeFocused();
  await expect(page).toHaveURL(/\/profile$/);

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  const translatedMenu = await openAvatar('Account menu');
  await translatedMenu.getByRole('button', { name: /^English\. / }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await expect(translatedMenu.getByRole('button', { name: '简体中文. 切换语言: English' })).toBeVisible();
});

test('one avatar check-in row claims when highlighted and opens the details when grey', async ({ page, isMobile }) => {
  await loginAsUser(page);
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
  await expect(menu.getByRole('button', { name: '立即签到' })).toHaveCount(0);
  await row.focus();
  await page.keyboard.press('Enter');
  await expect(row).toHaveAttribute('data-eligible', 'false');
  await expect(row).toBeFocused();
  expect(claims).toBe(1);
  await row.click();
  await expect(page).toHaveURL(/\/profile\?section=checkin$/);
  expect(claims).toBe(1);
});
