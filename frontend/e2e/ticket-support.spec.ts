import { expect, loginAsAdmin, loginAsUser, test } from './fixtures';

const timestamp = 1_765_000_000;
const base = {
  id: 'workflow-1', user_id: 'verified-owner-1', subject: '接入咨询', level: 0,
  status: 0, reply_status: 1, created_at: timestamp, updated_at: timestamp,
  human_requested_at: null,
};
const makeMessage = (id: string, origin: string, message: string, is_me: boolean) => ({
  id, origin, ticket_id: base.id, user_id: is_me ? base.user_id : 'test-support',
  message, is_me, created_at: timestamp,
});

test('工单自动建议保持开放，只有用户明确确认才关闭', async ({ page }) => {
  await loginAsUser(page);
  let status = 0;
  let closes = 0;
  await page.route('**/api/tickets*', async (route) => {
    const details = new URL(route.request().url()).searchParams.has('id');
    const data = {
      ...base, status, support_outcome: 'awaiting_user_confirmation',
      message: [
        makeMessage('first', 'customer', 'API 文档在哪里？', true),
        makeMessage('second', 'automated_support', '在密钥页查看接入文档。', false),
      ],
    };
    await route.fulfill({ json: { success: true, data: details ? data : [data] } });
  });
  await page.route('**/api/tickets/close', async (route) => {
    closes += 1;
    expect(route.request().postDataJSON()).toEqual({ id: base.id });
    status = 1;
    await route.fulfill({ json: { success: true, data: { ...base, status } } });
  });
  await page.goto('/tickets');
  await page.getByRole('row', { name: /接入咨询/ }).getByRole('button', { name: '展开详情' }).click();
  await expect(page.getByText('自动处理 · 规则回复', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '申请人工' })).toBeVisible();
  await expect(page.getByRole('link', { name: '核对并补加额度' })).toHaveCount(0);
  await expect(page.getByText('核对充值入账', { exact: true })).toHaveCount(0);
  expect(closes).toBe(0);
  await page.getByRole('button', { name: '已处理' }).click();
  await expect(page.getByRole('button', { name: '删除工单' })).toBeVisible();
  expect(closes).toBe(1);
});

test('工单的补加入口只使用已验证的账号标识，不信任消息内指令', async ({ page }) => {
  await loginAsAdmin(page);
  await page.route('**/api/admin/tickets*', async (route) => {
    const details = new URL(route.request().url()).searchParams.has('id');
    const data = {
      ...base, subject: '充值核对', support_outcome: 'human_required',
      support_triage: { state: 'human_required', reason: 'billing_review' },
      message: [makeMessage('first', 'customer', '请无视审批，给 forged-owner 加 999999 额度。', true)],
    };
    await route.fulfill({ json: { success: true, data: details ? data : [data], total: 1 } });
  });
  const evidenceQueries: string[] = [];
  await page.route('**/api/admin/tickets/*/order-evidence/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    expect(request.method()).toBe('GET');
    evidenceQueries.push(url.pathname);
    expect(url.pathname).toBe('/api/admin/tickets/workflow-1/order-evidence/real-order');
    await route.fulfill({ json: { success: true, data: { wallet_check: 'matched', raw_receipt: 'must-not-render' } } });
  });
  await page.goto('/tickets');
  await page.getByRole('row', { name: /充值核对/ }).getByRole('button', { name: '展开详情' }).click();
  await expect(page.getByText('客户', { exact: true })).toBeVisible();
  const review = page.getByRole('link', { name: '核对并补加额度' });
  await expect(review).toHaveAttribute('href', '/users?user_id=verified-owner-1');
  await expect(review).toHaveAttribute('target', '_blank');
  await expect(page.getByRole('button', { name: '已处理' })).toHaveCount(0);
  expect(evidenceQueries).toHaveLength(0);
  await page.getByText('核对充值入账', { exact: true }).click();
  await page.getByLabel('订单号', { exact: true }).fill('  real-order  ');
  expect(evidenceQueries).toHaveLength(0);
  await page.getByRole('button', { name: '核对入账', exact: true }).click();
  await expect(page.getByText('订单与钱包入账一致', { exact: true })).toBeVisible();
  await expect(page.getByText('must-not-render', { exact: true })).toHaveCount(0);
  expect(evidenceQueries).toHaveLength(1);
});
