import { expect, loginAsUser, test } from './fixtures';

test('chat opens the image studio without losing the current draft or starting a paid call', async ({ page, isMobile }) => {
  await loginAsUser(page);
  const generateCalls: string[] = [];
  page.context().on('request', (request) => {
    if (new URL(request.url()).pathname === '/v1/images/generations') generateCalls.push(request.method());
  });
  await page.goto('/chat');
  const draft = page.locator('.asst-composer textarea').first();
  await draft.fill('保留我的聊天草稿');
  if (isMobile) await page.getByRole('button', { name: '更多操作', exact: true }).click();
  const studioWait = page.waitForEvent('popup');
  await page.getByRole('link', { name: '图片生成', exact: true }).click();
  const studio = await studioWait;
  await expect(studio.getByRole('heading', { name: '图片生成', exact: true })).toBeVisible();
  await expect(studio.getByRole('button', { name: '生成图片', exact: true })).toBeDisabled();
  await expect(studio.getByRole('textbox', { name: '提示词' })).toBeVisible();
  expect(await studio.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(studio.viewportSize()!.width);
  await expect(draft).toHaveValue('保留我的聊天草稿');
  expect(generateCalls).toEqual([]);
});
