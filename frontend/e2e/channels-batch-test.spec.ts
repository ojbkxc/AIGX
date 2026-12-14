import { expect, loginAsAdmin, test } from './fixtures';

test('bulk test uses four slots and stops dispatching queued providers without discarding running results', async ({ page }) => {
  await loginAsAdmin(page);
  const channels = Array.from({ length: 6 }, (_, i) => ({
    id: `fixture-${i}`, seq: i + 1, name: `fixture-${i}`, status: 'enabled', channel_type: 'openai_compatible',
  }));
  let active = 0;
  let peak = 0;
  let sent = 0;
  let allowResponses!: () => void;
  const responseGate = new Promise<void>((resolve) => { allowResponses = resolve; });
  await page.route('**/api/channels**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/channels' && route.request().method() === 'GET') {
      if (url.searchParams.get('view') === 'selection') return route.fulfill({ json: {
        success: true, view: 'selection', scope: 'testable', complete: true,
        total: channels.length, ids: channels.map((channel) => channel.id),
      } });
      return route.fulfill({ json: {
        success: true, data: channels, total: channels.length, view: 'page', page: 1,
        page_size: 20, all_total: channels.length,
      } });
    }
    if (!/^\/api\/channels\/fixture-\d\/test$/.test(url.pathname)) return route.fallback();
    sent++;
    active++;
    peak = Math.max(peak, active);
    await responseGate;
    active--;
    return route.fulfill({ json: { success: true, data: { success: !url.pathname.includes('fixture-1') } } });
  });

  try {
    await page.goto('/channels');
    await expect(page.locator('tbody tr')).toHaveCount(6);
    await page.getByLabel('更多操作', { exact: true }).click();
    await page.getByRole('button', { name: '测试所有供应商' }).click();
    await expect.poll(() => sent).toBe(4);
    await expect(page.getByText('供应商测试：0/6 完成，4 个进行中')).toBeVisible();
    await expect(page.getByTitle('测试连通性').first()).toBeDisabled();
    await page.getByRole('button', { name: '停止未开始的测试' }).click();
    await expect(page.getByText('已停止派发，等待已发出的测试结束')).toBeVisible();
    allowResponses();
    await expect(page.getByText('已停止派发：3/4 个已测供应商连通，2 个未开始')).toBeVisible();
    expect(sent).toBe(4);
    expect(peak).toBe(4);
  } finally {
    allowResponses();
  }
});
