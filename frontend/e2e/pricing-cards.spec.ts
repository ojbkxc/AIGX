import { expect, loginAsAdmin, loginAsUser, test } from './fixtures';

test('模型价格默认展示卡片，长名称不溢出，同一标签页可恢复列表', async ({ page, isMobile }) => {
  await loginAsUser(page);
  await page.addInitScript(() => localStorage.setItem('mpg:view', 'table'));
  const model = 'sample-long-name-for-a-vision-model-with-extended-context/google/gemini-2.5-flash';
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
  expect(await card.evaluate(el => parseFloat(getComputedStyle(el).borderTopLeftRadius))).toBeGreaterThanOrEqual(20);
  const icon = card.locator('.mpg-card-mark img');
  await expect(icon).toHaveAttribute('src', '/providers/gemini-color.svg');
  await expect.poll(() => icon.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await expect(card.locator('.mpg-card-price-block')).toHaveCount(1);
  await expect(card.locator('.mpg-card-endpoints')).toHaveCount(0);
  await card.getByRole('button', { name: '显示模型详情' }).click();
  await expect(card.locator('.mpg-card-endpoints')).toHaveText('/v1/chat/completions');
  await card.getByRole('button', { name: '收起模型详情' }).click();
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
  if (isMobile) await page.setViewportSize({ width: 320, height: 820 });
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
  await expect(page.locator('.mpg-table .mpg-model-mark img')).toHaveAttribute('src', '/providers/gemini-color.svg');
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

test('价格卡片按可用宽度分列，切换币种和展开一张卡不撑开其他行', async ({ page, isMobile }) => {
  await loginAsUser(page);
  await page.goto('/pricing');
  const cards = page.locator('.mpg-market-card');
  await expect(cards).toHaveCount(4);
  const firstRowSize = () => cards.evaluateAll(items =>
    items.filter(card => card.getBoundingClientRect().top === items[0].getBoundingClientRect().top).length);
  if (isMobile) {
    await expect.poll(firstRowSize).toBe(1);
  } else {
    for (const [width, columns] of [[1728, 4], [1440, 4], [1024, 2], [1366, 3]]) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(firstRowSize).toBe(columns);
    }
    const prices = await cards.evaluateAll(items => items.slice(0, 3).map(item =>
      item.querySelector('.mpg-card-prices')!.getBoundingClientRect().top));
    expect(new Set(prices).size).toBe(1);
  }
  const billing = page.locator('.mpg-billing-info');
  await expect(billing).toBeHidden();
  await page.getByText('计费说明', { exact: true }).click();
  await expect(billing).toContainText('按量模型按 Token 扣费');
  await expect(billing).toBeVisible();
  await page.getByText('计费说明', { exact: true }).click();
  for (const currency of ['USD', 'CNY']) {
    await page.getByRole('combobox', { name: '货币' }).selectOption(currency);
    await expect(cards.locator('.mpg-token-prices .mpg-price').first()).toContainText(currency === 'USD' ? '$' : '¥');
    expect(await cards.evaluateAll(items => items.every(card =>
      card.scrollWidth <= card.clientWidth + 1 &&
      Array.from(card.querySelectorAll('.mpg-price')).every(price =>
        price.getBoundingClientRect().height < 2 * parseFloat(getComputedStyle(price).lineHeight))))).toBe(true);
  }
  const last = cards.last();
  const before = await last.evaluate(el => el.clientHeight);
  const expand = cards.first().getByRole('button', { name: '显示模型详情' });
  await expand.click();
  await expect(cards.first().getByRole('button', { name: '收起模型详情' })).toHaveAttribute('aria-expanded', 'true');
  expect(await last.evaluate(el => el.clientHeight)).toBe(before);
  await expect(cards.first().getByRole('button', { name: '复制模型 ID' })).toHaveCount(1);
});
