import { test, expect, loginAsAdmin, loginAsUser, newChatSession } from './fixtures';

test('a customer can start from a sample without sending or losing a draft when model loading fails', async ({ page }) => {
  await loginAsUser(page);
  let modelReads = 0;
  await page.route('**/api/models/available', (route) => {
    modelReads += 1;
    return modelReads === 1
      ? route.fulfill({ status: 503, json: { error: { message: 'test unavailable' } } })
      : route.fulfill({ json: { success: true, data: [] } });
  });
  const chatSends: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/channels/chat_test')) chatSends.push(req.url());
  });
  await page.goto('/chat');
  await newChatSession(page);
  await expect(page.getByText('模型列表加载失败，重试不会清除你输入的内容。')).toBeVisible();
  const composer = page.locator('.asst-composer textarea').first();
  await composer.fill('我的草稿');
  const suggestion = page.locator('.asst-suggest').first();
  await suggestion.click();
  await expect(composer).toHaveValue(/^我的草稿\n\n.+/s);
  const retained = await composer.inputValue();
  expect(chatSends).toEqual([]);
  await page.locator('.asst-start-recovery').getByRole('button', { name: '重试' }).click();
  const recovery = page.locator('.asst-start-recovery');
  await expect(recovery).toContainText('你的账号暂时没有可用模型。价格信息不代表账号已获得使用权限。');
  await expect(composer).toHaveValue(retained);
  await expect(recovery.getByRole('link', { name: '联系管理员' })).toHaveAttribute('href', '/tickets');
  await expect(recovery.getByRole('link', { name: '查看当前模型价格' })).toHaveAttribute('href', '/pricing?model=glm-4');
  await expect(page.locator('.asst-start-recovery').getByRole('link', { name: '模型管理' })).toHaveCount(0);
  expect(chatSends).toEqual([]);
});

test('chat requests an automatic title after a completed reply, not when opening history', async ({ page }) => {
  await loginAsUser(page);
  await page.goto('/chat');
  await newChatSession(page);
  const sentText = '给刚完成的对话生成标题';
  await page.locator('.asst-composer textarea').first().fill(sentText);
  const titleRequest = page.waitForRequest((req) =>
    req.method() === 'POST' && new URL(req.url()).pathname === '/api/channels/chat_test' &&
    req.postDataJSON()?.stream === false && req.postDataJSON()?.message?.includes(sentText));
  await page.locator('.asst-send').click();
  await expect(page.locator('.asst-msg.bot').last()).toContainText('两跳链路验证');
  const request = (await titleRequest).postDataJSON();
  expect(JSON.parse(request.message)).toEqual([
    { role: 'user', text: sentText },
    { role: 'assistant', text: '两跳链路验证' },
  ]);
});

test('customer navigation does not request admin schedules and keeps API help available', async ({ page }) => {
  await loginAsUser(page);
  const adminRequests: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/api/scheduled-tasks')) adminRequests.push(req.url());
  });
  await page.goto('/');
  const apiAccess = page.getByRole('region', { name: '接入 API' });
  const chat = apiAccess.getByRole('link', { name: '打开聊天' });
  await expect(chat).toBeVisible();
  await expect(chat).toHaveAttribute('href', '/chat');
  await expect(apiAccess.getByRole('link', { name: 'API 接入文档' })).toHaveAttribute('href', '/keys?tab=docs');
  await page.getByRole('region', { name: '我的用量' }).getByRole('link', { name: '用量日志' }).click();
  await expect(page.getByRole('heading', { name: '请求日志', level: 1, exact: true })).toBeVisible();
  await expect(page.getByText('查看你的请求、用量和费用。')).toBeVisible();
  await expect(page.getByRole('heading', { name: '日志与审计' })).toHaveCount(0);
  expect(adminRequests).toEqual([]);
});

test('admin dashboard takes failed-request investigations directly to filtered logs', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/');
  await page.getByRole('link', { name: '查看失败日志' }).click();
  await expect(page).toHaveURL(/\/logs\?status=error$/);
  await expect(page.locator('.lg-applied-filters')).toContainText('失败');
});
