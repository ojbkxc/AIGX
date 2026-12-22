import { expect, loginAsUser, test } from './fixtures';

const models = [
  { model_name: 'token-only', price_type: 'token', input_price: 8, output_price: 16, cache_price: 4, capabilities: ['chat'] },
  { model_name: 'token-dual', price_type: 'token', input_price: 8, output_price: 16, count_price: 4 },
  { model_name: 'per-call', price_type: 'count', input_price: 8 },
  { model_name: 'no-charge', price_type: 'free' },
].map((model) => ({ ...model, priced: true, listed: true }));

test('customer cards keep real tariffs visible and remove only irrelevant price blocks on mobile', async ({ page }, info) => {
  await loginAsUser(page);
  let mode = 'token';
  await page.route('**/api/pricing/public', (route) => route.fulfill({
    json: { success: true, data: { currencies: { CNY: 8 }, models, user_billing_mode: mode } },
  }));
  await page.addInitScript(() => sessionStorage.setItem('mpg:view', 'table'));
  await page.goto('/pricing');
  const row = (name: string) => page.locator('.mpg-table-simple tbody tr').filter({ hasText: name });
  const volume = (name: string) => row(name).locator('td[data-col^="按量价"]');
  const count = (name: string) => row(name).locator('td[data-col^="按次价"]');
  await expect(volume('token-only')).toContainText(/输入.*\$1.*输出.*\$2/s);
  await expect(volume('token-only')).toBeVisible();
  await expect(volume('token-dual')).toBeVisible();
  await expect(count('token-dual')).toBeVisible();
  await expect(count('token-dual')).toContainText('$0.5');
  await expect(count('per-call')).toContainText('按量套餐每次价');
  await expect(count('per-call')).toContainText('$1');
  await expect(volume('no-charge')).toContainText('免费');

  for (const empty of [count('token-only'), volume('per-call'), count('no-charge')]) {
    await expect(empty).toHaveCount(1);
    if (info.project.name === 'mobile') await expect(empty).toBeHidden();
    else await expect(empty).toBeVisible();
  }

  const quoteButton = row('token-only').getByRole('button', { name: '试算 token-only' });
  await quoteButton.click();
  const quote = page.getByRole('dialog', { name: '费用试算' });
  await expect(quote.getByText('token-only', { exact: true })).toBeVisible();
  await expect(quote.getByRole('textbox', { name: '输入 Token 数' })).toHaveValue('10000');
  await expect(quote.getByRole('textbox', { name: '输出 Token 数' })).toHaveValue('2000');
  await quote.getByRole('button', { name: '关闭' }).click();
  await expect(quote).toHaveCount(0);

  await page.getByRole('checkbox', { name: '对比 token-only' }).check();
  await page.getByRole('checkbox', { name: '对比 token-dual' }).check();
  await page.getByRole('button', { name: /对比已选/ }).click();
  await page.getByRole('button', { name: '对比试算' }).click();
  const comparison = page.getByRole('dialog', { name: '对比试算' });
  await expect(comparison.getByText('token-only', { exact: true })).toBeVisible();
  await expect(comparison.getByText('token-dual', { exact: true })).toBeVisible();
  await expect(comparison.getByRole('textbox', { name: '输出 Token 数' })).toHaveValue('2000');
  const quoteRequests: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/pricing/estimate') quoteRequests.push(request.url());
  });
  const presets = comparison.getByRole('group', { name: '常用 Token 量' });
  await presets.getByRole('button', { name: '输入 1,000 / 输出 500 Token' }).click();
  await expect(comparison.getByRole('textbox', { name: '输入 Token 数' })).toHaveValue('1000');
  await expect(comparison.getByRole('textbox', { name: '输出 Token 数' })).toHaveValue('500');
  expect(quoteRequests).toHaveLength(0);
  await comparison.getByRole('button', { name: '关闭' }).click();
  await expect(comparison).toHaveCount(0);

  mode = 'count';
  await page.reload();
  await expect(count('token-only')).toBeVisible();
  await expect(count('token-only')).toContainText('按固定额度');
  await expect(count('per-call')).toContainText('按固定额度');
  await expect(count('token-dual')).toContainText('$0.5');

  await row('token-only').getByRole('button', { name: 'token-only', exact: true }).click();
  await page.getByRole('link', { name: '模型定价链接' }).click();
  await expect(page).toHaveURL(/\/pricing\?model=token-only$/);
  await expect(page.getByRole('textbox', { name: '搜索模型' })).toHaveValue('token-only');
  await expect(row('token-dual')).toHaveCount(0);
  await row('token-only').getByRole('button', { name: 'token-only', exact: true }).click();
  await page.getByRole('link', { name: '查看调用示例' }).click();
  await expect(page).toHaveURL(/\/keys\?model=token-only$/);
  const first = page.getByRole('region', { name: '快速接入' }).locator('details').filter({ hasText: '发送第一条真实消息' });
  await expect(first.locator('pre')).toContainText('"model":"token-only"');
  await expect(first.locator('pre')).toContainText('$AIGX_API_KEY');

  const generationRequests: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/channels/chat_test') generationRequests.push(request.url());
  });
  await page.addInitScript(() => sessionStorage.setItem('mpg:view', 'table'));
  await page.goto('/pricing');
  await row('token-only').getByRole('button', { name: 'token-only', exact: true }).click();
  await page.getByRole('link', { name: '试用此模型' }).click();
  await expect(page).toHaveURL(/\/chat\?try_model=token-only$/);
  const trial = page.getByRole('region', { name: '试用此模型' });
  await expect(trial.getByText('token-only', { exact: true })).toBeVisible();
  await expect(trial.getByRole('alert')).toContainText('不会自动选择其他对外模型 ID');
  await expect(trial.getByRole('button', { name: '发送' })).toHaveCount(0);
  expect(generationRequests).toHaveLength(0);

  await trial.getByRole('link', { name: '返回模型价格' }).click();
  await row('token-only').getByRole('button', { name: 'token-only', exact: true }).click();
  const usage = page.getByRole('link', { name: '查看我的用量' });
  await expect(usage).toHaveAttribute('href', '/logs?model=token-only');
  const filtered = page.waitForRequest(request => {
    const url = new URL(request.url());
    return url.pathname === '/api/logs/requests' && url.searchParams.get('model') === 'token-only';
  });
  await usage.click();
  const query = new URL((await filtered).url()).searchParams;
  expect(query.has('start')).toBe(false);
  expect(query.has('end')).toBe(false);
  expect(query.has('channel')).toBe(false);
  await expect(page.getByRole('textbox', { name: '模型', exact: true }).first()).toHaveValue('token-only');
});

test('model gallery shares tariff, comparison and capability state with the list', async ({ page }) => {
  await loginAsUser(page);
  let reads = 0;
  await page.route('**/api/pricing/public', route => {
    reads++;
    return route.fulfill({ json: { success: true, data: { currencies: { CNY: 8 }, models: [
      { ...models[0], context_length: 131072 }, ...models.slice(1),
    ], user_billing_mode: 'token' } } });
  });
  await page.goto('/pricing');
  await page.getByRole('button', { name: '模型价格', exact: true }).click();
  const cards = page.locator('.mpg-market-card');
  await expect(cards).toHaveCount(4);
  const token = cards.filter({ hasText: 'token-only' });
  await expect(token).toContainText(/输入.*\$1.*输出.*\$2/s);
  await expect(token).toContainText(/缓存.*\$0.5/);
  await token.getByRole('checkbox').check();
  await token.getByRole('button', { name: '显示模型详情' }).click();
  await expect(token.getByRole('link', { name: '查看调用示例' })).toHaveAttribute('href', '/keys?model=token-only');
  await token.locator('.mpg-market-tags button').click();
  await expect(cards).toHaveCount(1);
  await page.getByRole('button', { name: '模型列表', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: '对比 token-only' })).toBeChecked();
  await page.getByRole('button', { name: '清除搜索与筛选' }).click();
  await expect(page.locator('.mpg-table .mpg-model')).toHaveCount(4);
  expect(reads).toBe(1);
});
