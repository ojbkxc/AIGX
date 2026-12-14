import { expect, loginAsUser, test } from './fixtures';
import type { Page } from '@playwright/test';

async function openChoices(page: Page): Promise<void> {
  await page.locator('[data-asst-trigger="model"]').click();
  await page.locator('.asst-model-pop').getByRole('button', { name: /^模型/ }).click();
}

test('ordinary chat searches, stars, uses, and restores a model without changing accounts or access', async ({ page, isMobile }) => {
  await loginAsUser(page);
  let owner = 'model-owner-a';
  await page.route('**/api/users/me', (route) => route.fulfill({ json: { success: true, data: { id: owner, role: 'user' } } }));
  await page.route('**/api/models/available', (route) => route.fulfill({ json: { success: true, data: ['glm-4', 'claude-3', 'gpt-4o-mini'] } }));
  await page.goto('/chat');
  await expect(page.locator('[data-asst-trigger="model"]')).toContainText('glm-4');
  await openChoices(page);
  const selector = page.locator('.asst-model-pop');
  const search = selector.getByRole('textbox', { name: '搜索模型…' });
  await expect(search).toBeFocused();
  const box = await selector.boundingBox();
  const viewport = page.viewportSize();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport!.width);
  const favorite = selector.getByRole('button', { name: '收藏模型 claude-3' });
  if (isMobile) await favorite.tap();
  else await favorite.click();
  await expect(selector.getByRole('group', { name: '收藏模型' })).toContainText('claude-3');
  await expect(page.locator('[data-asst-trigger="model"]')).toContainText('glm-4');
  await search.fill('GPT');
  await expect(selector.getByRole('button', { name: 'claude-3', exact: true })).toHaveCount(0);
  await search.press('ArrowDown');
  const target = selector.getByRole('button', { name: 'gpt-4o-mini', exact: true });
  await expect(target).toBeFocused();
  await target.press('Enter');
  await expect(page.locator('[data-asst-trigger="model"]')).toContainText('gpt-4o-mini');
  await expect(page.locator('[data-asst-trigger="model"]')).toBeFocused();

  const reply = page.waitForResponse('**/api/channels/chat_test');
  const composer = page.locator('.asst-composer textarea');
  await composer.fill('模型选择回归');
  await composer.press('Enter');
  expect((await reply).request().postDataJSON().model).toBe('gpt-4o-mini');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('aigx.chat.model-memory.v1.model-owner-a'))).toContain('"recent":["gpt-4o-mini"]');
  await page.reload();
  await openChoices(page);
  await expect(selector.getByRole('group', { name: '最近使用的模型' })).toContainText('gpt-4o-mini');
  await expect(selector.getByRole('group', { name: '收藏模型' })).toContainText('claude-3');
  owner = 'model-owner-b';
  await page.reload();
  await openChoices(page);
  await expect(selector.getByRole('button', { name: '收藏模型 claude-3' })).toHaveAttribute('aria-pressed', 'false');
  await expect(selector.getByRole('group', { name: '最近使用的模型' })).toHaveCount(0);
});
