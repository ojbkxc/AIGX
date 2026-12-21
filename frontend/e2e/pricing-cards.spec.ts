import { expect, loginAsAdmin, loginAsUser, test } from './fixtures';

test('模型价格首次访问展示卡片，长名称不溢出，已选列表可恢复', async ({ page }) => {
  await loginAsUser(page);
  const model = 'sample-long-name-for-a-vision-model-with-extended-context';
  await page.route('**/api/pricing/public', route => route.fulfill({ json: { success: true, data: {
    currencies: { CNY: 8 }, user_billing_mode: 'token', models: [
      { model_name: model, vendor: 'Example', price_type: 'token', input_price: 8, output_price: 16,
        capabilities: ['chat', 'vision'], context_length: 128000, endpoints: ['/v1/chat/completions'] },
      { model_name: 'image-small', price_type: 'count', input_price: 8 },
      { model_name: 'local-chat', price_type: 'free' },
    ],
  } } }));
  await page.goto('/pricing');
  await expect(page.getByRole('heading', { level: 1, name: '模型价格' })).toBeVisible();
  const card = page.locator('.mpg-card').filter({ hasText: model });
  await expect(page.locator('[data-model="local-chat"]').getByText('免费', { exact: true })).toHaveCount(1);
  await expect(card.locator('.mpg-card-vendor')).toHaveText('Example');
  await expect(card.locator('.mpg-card-price-block')).toHaveCount(1);
  await expect(card.locator('.mpg-card-endpoints')).toHaveText('/v1/chat/completions');
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  const currency = page.getByRole('combobox', { name: '货币' });
  const sort = page.getByRole('combobox', { name: '排序', exact: true });
  const price = card.locator('.mpg-card-price-block');
  const usd = await price.innerText();
  await currency.selectOption('CNY');
  await expect.poll(() => price.innerText()).not.toBe(usd);
  await sort.selectOption('model-desc');
  const cards = page.locator('.mpg-card[data-model]');
  await expect(cards.first()).toHaveAttribute('data-model', 'local-chat');
  await expect(cards.nth(1)).toHaveAttribute('data-model', model);
  await sort.selectOption('model');
  await expect(cards.nth(1)).toHaveAttribute('data-model', 'image-small');
  for (const picker of [currency, sort]) {
    expect(await picker.evaluate((el: HTMLSelectElement) => {
      const style = getComputedStyle(el);
      const ctx = document.createElement('canvas').getContext('2d')!;
      ctx.font = style.font;
      return ctx.measureText(el.selectedOptions[0].text).width
        <= el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    })).toBe(true);
  }
  await card.getByRole('button', { name: model, exact: true }).click();
  await expect(page.getByRole('dialog', { name: model })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '模型列表', exact: true }).click();
  await page.reload();
  await expect(page.locator('.mpg-table')).toBeVisible();
});

test('用户角色与分组筛选请求后端并保持在 URL 中', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/users');
  await page.getByRole('combobox', { name: '按分组筛选' }).selectOption('default');
  const request = page.waitForRequest(r => {
    const url = new URL(r.url());
    return url.pathname === '/api/users' && url.searchParams.get('group') === 'default'
      && url.searchParams.get('role') === 'admin' && url.searchParams.get('page') === '1';
  });
  await page.getByRole('combobox', { name: '按角色筛选' }).selectOption('admin');
  await request;
  await page.reload();
  await expect(page.getByRole('combobox', { name: '按分组筛选' })).toHaveValue('default');
  await expect(page.getByRole('combobox', { name: '按角色筛选' })).toHaveValue('admin');
});
