import type { Page } from '@playwright/test';
import { test, expect, loginAsAdmin } from './fixtures';

async function gallery(page: Page, options: { dataSaver?: boolean } = {}) {
  await loginAsAdmin(page);
  await page.addInitScript(({ dataSaver }) => {
    Object.defineProperty(navigator, 'deviceMemory', { configurable: true, value: 8 });
    if (dataSaver) Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true } });
  }, options);
  await page.route('**/api/dreamland/characters', (route) => route.fulfill({
    json: { success: true, data: [
      { id: 'sample-warm-night', name: '月光角色' },
      { id: 'sample-tea-house', name: '茶馆角色' },
      { id: 'sample-tutor', name: '换过头像的角色', avatar: '/dreamland/artwork/lin-zhixia-preview.webp' },
    ] },
  }));
  const effectRequests: string[] = [];
  page.on('request', (request) => {
    if (/\/assets\/dreamland-card-motion-[^/]+\.(?:js|css)$/.test(new URL(request.url()).pathname)) {
      effectRequests.push(request.url());
    }
  });
  await page.goto('/dreamland');
  const moon = page.getByRole('button', { name: '预览角色：月光角色' });
  const tea = page.getByRole('button', { name: '预览角色：茶馆角色' });
  await expect(moon.locator('img')).toBeVisible();
  return { moon, tea, effectRequests };
}

test('loads one character-specific effect after interaction, never on the initial gallery', async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const { moon, tea, effectRequests } = await gallery(page);
  const effect = page.locator('.dreamland-card-motion');
  await expect(effect).toHaveCount(0);
  expect(effectRequests).toEqual([]);
  if (info.project.name === 'desktop') {
    await moon.hover();
    await expect(effect).toHaveAttribute('data-effect', 'radio');
    await expect(effect).toHaveCount(1);
    await page.mouse.move(0, 0);
    await expect(effect).toHaveCount(0);
  }

  await moon.click();
  const first = page.getByRole('dialog', { name: '月光角色' });
  const inPreview = first.locator('.dreamland-card-motion');
  await expect(inPreview).toHaveAttribute('data-effect', 'radio');
  await expect(effect).toHaveCount(1);
  await expect(inPreview).toHaveAttribute('aria-hidden', 'true');
  const animations = await inPreview.evaluate((node) => getComputedStyle(node).animationIterationCount);
  expect(animations).toBe('1');
  await expect(effect).toHaveCount(0, { timeout: 3000 });
  await expect(first.locator('img')).toBeVisible();
  expect(effectRequests.some((url) => url.endsWith('.js'))).toBeTruthy();

  await page.keyboard.press('Escape');
  await tea.click();
  const second = page.getByRole('dialog', { name: '茶馆角色' });
  await expect(second.locator('.dreamland-card-motion')).toHaveAttribute('data-effect', 'steam');
  await expect(effect).toHaveCount(1);
  await expect(page).toHaveURL(/\/dreamland$/);
});

for (const mode of ['reduced-motion', 'data-saver'] as const) {
  test(`keeps portraits static under ${mode} without fetching the effect chunk`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: mode === 'reduced-motion' ? 'reduce' : 'no-preference' });
    const { moon, effectRequests } = await gallery(page, { dataSaver: mode === 'data-saver' });
    await moon.click();
    const preview = page.getByRole('dialog', { name: '月光角色' });
    await expect(preview.locator('img')).toBeVisible();
    await preview.locator('img').evaluate((node: HTMLImageElement) => node.decode());
    await expect(page.locator('.dreamland-card-motion')).toHaveCount(0);
    expect(effectRequests).toEqual([]);
  });
}

test('a replaced stock portrait stays static and does not load the effects', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const { effectRequests } = await gallery(page);
  await page.getByRole('button', { name: '预览角色：换过头像的角色' }).click();
  const preview = page.getByRole('dialog', { name: '换过头像的角色' });
  await preview.locator('img').evaluate((node: HTMLImageElement) => node.decode());
  await expect(preview.locator('img')).toHaveAttribute('src', '/dreamland/artwork/lin-zhixia-preview.webp');
  await expect(page.locator('.dreamland-card-motion')).toHaveCount(0);
  expect(effectRequests).toEqual([]);
});

test('turning on reduced motion while a preview plays leaves the open portrait static', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const { moon } = await gallery(page);
  await moon.click();
  const preview = page.getByRole('dialog', { name: '月光角色' });
  await expect(preview.locator('.dreamland-card-motion')).toHaveCount(1);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(preview.locator('.dreamland-card-motion')).toHaveCount(0);
  await expect(preview.locator('img')).toBeVisible();
  await expect(preview).toBeVisible();
});
