import { test, expect, loginAsUser } from './fixtures';

test('充值订单刷新失败时保留原状态，重试后显示最新支付状态', async ({ page }) => {
  await loginAsUser(page);
  await page.route('**/api/subscription/self', (route) => route.fulfill({ json: { success: true, data: [] } }));
  let reads = 0;
  await page.route(/\/api\/orders\/me(?:\?|$)/, (route) => {
    expect(route.request().method()).toBe('GET');
    const request = ++reads;
    // HTTP 200 但列表形状不对，不应被当成成功且没有订单。
    if (request === 2) return route.fulfill({ json: { success: true, data: {} } });
    return route.fulfill({ json: { success: true, data: [
      { id: 1, trade_no: 'test-order-257', amount: 10, money: 10, status: request === 1 ? 'pending' : 'paid' },
    ] } });
  });

  await page.goto('/my-orders');
  const panel = page.getByRole('tabpanel', { name: '充值订单' });
  await expect(panel.getByText('待支付', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: '刷新列表' }).click();
  await expect(panel.getByRole('alert')).toContainText('刷新失败，显示上次数据');
  await expect(panel.getByText('待支付', { exact: true })).toBeVisible();
  await expect(panel.getByText('暂无充值订单')).toHaveCount(0);

  await panel.getByRole('button', { name: '重试', exact: true }).click();
  await expect(panel.getByText('已支付', { exact: true })).toBeVisible();
  await expect(panel.getByRole('alert')).toHaveCount(0);
  expect(reads).toBe(3);
});

test('订阅订单首次读取失败可原地重试，成功空响应才显示暂无订单', async ({ page }) => {
  await loginAsUser(page);
  await page.route('**/api/subscription/self', (route) => route.fulfill({ json: { success: true, data: [] } }));
  let reads = 0;
  await page.route(/\/api\/subscription-orders\/me(?:\?|$)/, (route) => {
    expect(route.request().method()).toBe('GET');
    return ++reads === 1
      ? route.fulfill({ status: 400, json: { error: { message: '暂时无法读取' } } })
      : route.fulfill({ json: { success: true, data: [] } });
  });

  await page.goto('/my-orders?tab=subscription');
  const panel = page.getByRole('tabpanel', { name: '订阅订单' });
  await expect(panel.getByRole('alert')).toContainText('加载失败，请稍后重试');
  await expect(panel.getByText('暂无订阅订单')).toHaveCount(0);
  await panel.getByRole('button', { name: '重试', exact: true }).click();
  await expect(panel.getByText('暂无订阅订单')).toBeVisible();
  await expect(panel.getByRole('alert')).toHaveCount(0);
  expect(reads).toBe(2);
});

test('customer order history requests one server page at a time and keeps older servers compatible', async ({ page }) => {
  await loginAsUser(page);
  await page.route('**/api/subscription/self', (route) => route.fulfill({ json: { success: true, data: [] } }));
  const topupPages: Array<[number, number]> = [];
  const subscriptionPages: Array<[number, number]> = [];
  let total = 41;
  const row = (prefix: string, id: number) => ({
    id, trade_no: `${prefix}-${id}`, order_no: `${prefix}-${id}`, amount: 10, status: 'paid',
  });
  await page.route(/\/api\/orders\/me(?:\?|$)/, (route) => {
    const params = new URL(route.request().url()).searchParams;
    const at = Number(params.get('page'));
    const size = Number(params.get('page_size'));
    topupPages.push([at, size]);
    const first = (at - 1) * size;
    const data = Array.from({ length: Math.max(0, Math.min(size, total - first)) }, (_, i) => row('topup', first + i + 1));
    return route.fulfill({ json: { success: true, data, total, page: at, size } });
  });
  await page.route(/\/api\/subscription-orders\/me(?:\?|$)/, (route) => {
    const p = new URL(route.request().url()).searchParams;
    subscriptionPages.push([Number(p.get('page')), Number(p.get('page_size'))]);
    return route.fulfill({ json: { success: true, data: Array.from({ length: 21 }, (_, i) => row('sub', i + 1)) } });
  });

  await page.goto('/my-orders');
  const topup = page.getByRole('tabpanel', { name: '充值订单' });
  await expect(topup.getByRole('button', { name: 'topup-20', exact: true })).toBeVisible();
  await expect(topup.getByRole('button', { name: 'topup-21', exact: true })).toHaveCount(0);
  expect(topupPages).toEqual([[1, 20]]);
  expect(subscriptionPages).toEqual([]);
  await topup.getByRole('button', { name: '下一页' }).click();
  await expect(topup.getByRole('button', { name: 'topup-21', exact: true })).toBeVisible();
  await expect(topup.getByRole('button', { name: 'topup-1', exact: true })).toHaveCount(0);
  expect(topupPages).toEqual([[1, 20], [2, 20]]);

  total = 18;
  await topup.getByRole('button', { name: '刷新列表' }).click();
  await expect(topup.getByRole('button', { name: 'topup-18', exact: true })).toBeVisible();
  expect(topupPages).toEqual([[1, 20], [2, 20], [2, 20], [1, 20]]);
  await page.getByRole('tab', { name: '订阅订单' }).click();
  const subscription = page.getByRole('tabpanel', { name: '订阅订单' });
  await expect(subscription.getByRole('button', { name: 'sub-20', exact: true })).toBeVisible();
  expect(subscriptionPages).toEqual([[1, 20]]);
  await subscription.getByRole('button', { name: '下一页' }).click();
  await expect(subscription.getByRole('button', { name: 'sub-21', exact: true })).toBeVisible();
  expect(subscriptionPages).toEqual([[1, 20]]);
});
