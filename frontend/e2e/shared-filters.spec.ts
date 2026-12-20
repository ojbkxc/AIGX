import { expect, loginAsAdmin, test } from './fixtures';

for (const [path, selector] of [['/tickets', '.tk-filters'], ['/prompts', '.prompts-toolbar']]) {
  test(path + ' keeps quick search available when filters collapse', async ({ page }) => {
    await loginAsAdmin(page);
    await page.goto(path);
    const group = page.locator('.filter-disclosure').filter({ has: page.locator(selector) });
    const toggle = group.locator('.filter-disclosure-toggle');
    const search = group.locator('.filter-disclosure-bar input').first();
    const mobile = page.viewportSize()!.width <= 767;
    await expect(toggle).toHaveAttribute('aria-expanded', String(!mobile));
    await expect(search).toBeVisible();
    if (mobile) await toggle.click();
    await expect(group.locator(selector)).not.toHaveAttribute('hidden', '');
    await toggle.press('Enter');
    await expect(group.locator(selector)).toBeHidden();
    await expect(search).toBeVisible();
  });
}
