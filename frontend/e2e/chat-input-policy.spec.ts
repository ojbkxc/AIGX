import { test, expect, loginAsUser, newChatSession } from './fixtures';

test('输入规则拦截后草稿可编辑，下一次手动发送不夹带被拦内容', async ({ page }) => {
  await loginAsUser(page);
  const blocked = 'fixture policy-blocked message';
  const edited = 'fixture edited message';
  const sends: Array<{ message: unknown; history?: unknown }> = [];
  await page.route('**/api/channels/chat_test', async (route) => {
    const body = route.request().postDataJSON();
    if (!body.stream) return route.fallback();
    sends.push(body);
    if (body.message === blocked) {
      return route.fulfill({
        status: 403,
        json: { success: false, code: 'content_policy_blocked', error: 'Blocked by fixture', request_id: 'fixture-log-id' },
      });
    }
    return route.fallback();
  });

  await page.goto('/chat');
  await newChatSession(page);
  const composer = page.locator('.asst-composer textarea').first();
  await composer.fill(blocked);
  await page.locator('.asst-send').click();
  await expect(page.getByRole('alert').filter({ hasText: '未发给模型，也未扣费' })).toBeVisible();
  await expect(composer).toHaveValue(blocked);
  await expect(page.locator('.asst-msg').filter({ hasText: blocked })).toHaveCount(0);
  expect(sends).toHaveLength(1);

  await composer.fill(edited);
  await page.locator('.asst-send').click();
  await expect(page.locator('.asst-msg.bot').last()).toContainText('两跳链路验证');
  expect(sends).toHaveLength(2);
  expect(sends[1].message).toBe(edited);
  expect(JSON.stringify(sends[1].history)).not.toContain(blocked);
});
