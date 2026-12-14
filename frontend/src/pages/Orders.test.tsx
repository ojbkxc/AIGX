/**
 * 订单管理（管理员）操作回归：补单 / 删除 / 取消订阅。
 *
 * 钉住四件事（每条都有正控）：
 *   ① 补单：点击行内「补单」→ 二次确认弹窗 → 确认后才调 POST complete，
 *      成功后刷新列表 + success toast；
 *   ② 删除：同样先确认（danger），确认后调 DELETE，成功刷新；
 *   ③ 失败可见：后端报错（如「非 pending 不能补单」）留在弹窗内显示，
 *      弹窗不关闭、不弹 success toast、不刷新；
 *   ④ 取消订阅：订阅订单（paid）先按 user_id 查订阅、取同套餐 active 的
 *      订阅读 id，再调 cancel；查不到生效订阅时在弹窗内报错、不调 cancel。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import { i18nReady } from '../i18n';
import type { OrderItem, SubscriptionOrderItem, UserSubscriptionItem } from '../types';

const apiMock = vi.hoisted(() => ({
  listOrders: vi.fn(),
  getOrderDetail: vi.fn(),
  completeOrder: vi.fn(),
  archiveOrder: vi.fn(),
  adminListSubscriptionOrders: vi.fn(),
  adminGetSubscriptionOrder: vi.fn(),
  adminListUserSubscriptions: vi.fn(),
  adminCancelSubscription: vi.fn(),
}));

vi.mock('../api', () => ({ api: apiMock }));

const toastAdd = vi.fn();
vi.mock('../components/Toast', () => ({
  useToast: () => toastAdd,
}));

import Orders from './Orders';

const ok = <T,>(data: T): Promise<{ success: boolean; data: T }> =>
  Promise.resolve({ success: true, data });
const okList = <T,>(items: T[]): Promise<{ success: boolean; data: T[]; items: T[]; total: number }> =>
  Promise.resolve({ success: true, data: items, items, total: items.length });

const pendingOrder: OrderItem = {
  trade_no: 'TOPUP-PENDING-1',
  user_id: 'u-1',
  amount: 10,
  money: 10,
  quota: 2000,
  payment_method: 'alipay',
  status: 'pending',
  create_time: 1730000000,
};

const paidSubOrder: SubscriptionOrderItem = {
  order_no: 'SUB-1',
  user_id: 'u-2',
  order_type: 'new',
  plan_id: 'plan-1',
  plan_name: '专业版',
  period: '月',
  amount: 30,
  status: 'paid',
  create_time: 1730000200,
};

const activeSub: UserSubscriptionItem = {
  id: 'sub-1',
  user_id: 'u-2',
  plan_id: 'plan-1',
  amount_total: 0,
  amount_used: 0,
  start_time: 1730000205,
  end_time: 1732600000,
  status: 'active',
  source: 'balance',
  last_reset_time: 0,
  next_reset_time: 0,
  upgrade_group: '',
  prev_user_group: '',
  downgrade_group: '',
  allow_wallet_overflow: false,
  created_at: 1730000205,
  updated_at: 1730000205,
};

function renderOrders(): ReturnType<typeof render> {
  return render(
    <MemoryRouter>
      <Orders />
    </MemoryRouter>,
  );
}

/** 当前打开的确认弹窗（ConfirmDialog 的 role=dialog） */
async function findConfirmDialog(): Promise<HTMLElement> {
  return screen.findByRole('dialog');
}

beforeEach(async () => {
  await i18nReady;
  localStorage.setItem('i18n_lang', 'zh');
  await i18n.changeLanguage('zh');
  toastAdd.mockReset();
  Object.values(apiMock).forEach((fn) => fn.mockReset());

  apiMock.listOrders.mockImplementation(() => okList([pendingOrder]));
  apiMock.adminListSubscriptionOrders.mockImplementation(() => okList([paidSubOrder]));
  apiMock.getOrderDetail.mockImplementation(() => ok(pendingOrder));
  apiMock.adminGetSubscriptionOrder.mockImplementation(() => ok(paidSubOrder));
  apiMock.completeOrder.mockImplementation(() => ok(pendingOrder));
  apiMock.archiveOrder.mockImplementation(() => ok(null));
  apiMock.adminListUserSubscriptions.mockImplementation(() => ok([activeSub]));
  apiMock.adminCancelSubscription.mockImplementation(() => ok(activeSub));
});

afterEach(() => cleanup());

describe('订单管理：充值单操作', () => {
  const enterEvidence = (dialog: HTMLElement): void => {
    fireEvent.change(within(dialog).getByLabelText('支付交易参考号'), { target: { value: 'PROVIDER-42' } });
    fireEvent.change(within(dialog).getByLabelText('已核对实付金额（元）'), { target: { value: '10.00' } });
    fireEvent.change(within(dialog).getByLabelText('人工核对原因'), { target: { value: '核对支付平台回单' } });
  };

  it('补单：凭证和金额匹配后才允许确认，刷新列表并提示成功', async () => {
    renderOrders();
    await screen.findByText('TOPUP-PENDING-1');
    fireEvent.click(screen.getByRole('button', { name: '补单' }));
    const dialog = await findConfirmDialog();
    const confirm = within(dialog).getByRole<HTMLButtonElement>('button', { name: '确认补单并入账' });
    expect(confirm.disabled).toBe(true);
    enterEvidence(dialog);
    fireEvent.change(within(dialog).getByLabelText('已核对实付金额（元）'), { target: { value: '9.99' } });
    expect(confirm.disabled).toBe(true);
    expect(apiMock.completeOrder).not.toHaveBeenCalled();
    enterEvidence(dialog);
    fireEvent.click(confirm);
    await waitFor(() => expect(apiMock.completeOrder).toHaveBeenCalledWith('TOPUP-PENDING-1', {
      reference: 'PROVIDER-42', reason: '核对支付平台回单', paid_cents: 1000,
    }));
    await waitFor(() => expect(apiMock.listOrders).toHaveBeenCalledTimes(2));
    expect(toastAdd).toHaveBeenCalledWith('补单成功', 'success');
  });

  it('归档：二次确认后归档并刷新列表', async () => {
    renderOrders();
    await screen.findByText('TOPUP-PENDING-1');
    fireEvent.click(screen.getByRole('button', { name: '归档' }));
    const dialog = await findConfirmDialog();
    expect(within(dialog).getByText(/归档订单 TOPUP-PENDING-1/)).toBeTruthy();
    expect(apiMock.archiveOrder).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '归档' }));
    await waitFor(() => expect(apiMock.archiveOrder).toHaveBeenCalledWith('TOPUP-PENDING-1'));
    await waitFor(() => expect(apiMock.listOrders).toHaveBeenCalledTimes(2));
    expect(toastAdd).toHaveBeenCalledWith('订单已归档', 'success');
  });

  it('补单失败保留凭证与错误，不提示成功或刷新', async () => {
    apiMock.completeOrder.mockRejectedValue(new Error('Order not found or not pending'));
    renderOrders();
    await screen.findByText('TOPUP-PENDING-1');
    fireEvent.click(screen.getByRole('button', { name: '补单' }));
    const dialog = await findConfirmDialog();
    enterEvidence(dialog);
    fireEvent.click(within(dialog).getByRole('button', { name: '确认补单并入账' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Order not found or not pending');
    expect(within(dialog).getByLabelText<HTMLInputElement>('支付交易参考号').value).toBe('PROVIDER-42');
    expect(toastAdd).not.toHaveBeenCalled();
    expect(apiMock.listOrders).toHaveBeenCalledTimes(1);
  });
});

describe('订单管理：订阅单操作', () => {
  it('取消订阅：按用户查订阅 → 调 cancel → 刷新并提示', async () => {
    renderOrders();
    await screen.findByText('TOPUP-PENDING-1'); // 充值 Tab 先就绪（正控：页面已挂载）

    fireEvent.click(screen.getByRole('tab', { name: '订阅订单' }));
    await screen.findByText('SUB-1');

    fireEvent.click(screen.getByRole('button', { name: '取消订阅' }));
    const dialog = await findConfirmDialog();
    expect(within(dialog).getByText(/确认取消用户 u-2 的「专业版」订阅/)).toBeTruthy();
    expect(apiMock.adminListUserSubscriptions).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: '取消订阅' }));
    await waitFor(() => expect(apiMock.adminListUserSubscriptions).toHaveBeenCalledWith('u-2'));
    await waitFor(() => expect(apiMock.adminCancelSubscription).toHaveBeenCalledWith('sub-1'));
    await waitFor(() => expect(apiMock.adminListSubscriptionOrders).toHaveBeenCalledTimes(2));
    expect(toastAdd).toHaveBeenCalledWith('已取消订阅', 'success');
  });

  it('没有生效订阅：弹窗内报错，不调 cancel（反控）', async () => {
    apiMock.adminListUserSubscriptions.mockImplementation(() => ok([]));
    renderOrders();
    await screen.findByText('TOPUP-PENDING-1');

    fireEvent.click(screen.getByRole('tab', { name: '订阅订单' }));
    await screen.findByText('SUB-1');

    fireEvent.click(screen.getByRole('button', { name: '取消订阅' }));
    const dialog = await findConfirmDialog();
    fireEvent.click(within(dialog).getByRole('button', { name: '取消订阅' }));

    await waitFor(() =>
      expect(screen.getByText('未找到该用户在该套餐上的生效订阅')).toBeTruthy(),
    );
    expect(apiMock.adminCancelSubscription).not.toHaveBeenCalled();
    expect(toastAdd).not.toHaveBeenCalled();
  });
});

describe('订单管理：重新打开同一笔订单', () => {
  it.each([
    { tab: '充值订单', number: pendingOrder.trade_no, listRow: pendingOrder, detailApi: apiMock.getOrderDetail },
    { tab: '订阅订单', number: paidSubOrder.order_no, listRow: paidSubOrder, detailApi: apiMock.adminGetSubscriptionOrder },
  ])('$tab 详情不会被前一次请求的迟到响应覆盖', async ({ tab, number, listRow, detailApi }) => {
    type Reply = { success: boolean; data: typeof listRow };
    let resolveOld = (_reply: Reply): void => {};
    let resolveCurrent = (_reply: Reply): void => {};
    detailApi.mockImplementationOnce(() => new Promise<Reply>((resolve) => { resolveOld = resolve; }))
      .mockImplementationOnce(() => new Promise<Reply>((resolve) => { resolveCurrent = resolve; }));
    renderOrders();
    fireEvent.click(screen.getByRole('tab', { name: tab }));
    const open = await screen.findByRole('button', { name: number });
    fireEvent.click(open);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    fireEvent.click(await screen.findByRole('button', { name: number }));
    expect(detailApi).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveCurrent({ success: true, data: { ...listRow, status: 'paid' } });
    });
    expect(within(await screen.findByRole('dialog')).getByText('已支付')).toBeTruthy();
    await act(async () => {
      resolveOld({ success: true, data: { ...listRow, status: 'expired' } });
    });
    const currentDialog = await screen.findByRole('dialog');
    expect(within(currentDialog).getByText('已支付')).toBeTruthy();
    expect(within(currentDialog).queryByText('已过期')).toBeNull();
  });
});
