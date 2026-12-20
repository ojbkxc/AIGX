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
  createManualOrder: vi.fn(),
  listUsers: vi.fn(),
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
  user_username: 'tester',
  user_email: 'test@example.test',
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
  user_username: 'subscriber',
  user_email: 'sub@example.test',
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
  apiMock.completeOrder.mockImplementation(() => ok({ ...pendingOrder, status: 'paid' }));
  apiMock.listUsers.mockImplementation(() => okList([{ id: 'u-1', username: 'tester', email: 'test@example.test' }]));
  apiMock.createManualOrder.mockImplementation(() => ok({
    ...pendingOrder, trade_no: 'MANUAL-1', payment_method: 'manual',
  }));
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
    await screen.findByRole('button', { name: pendingOrder.trade_no });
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

  it('补单只需要金额，处理中不重复发送', async () => {
    let resolve: (value: { success: boolean; data: OrderItem }) => void = () => undefined;
    apiMock.completeOrder.mockImplementation(() => new Promise((done) => { resolve = done; }));
    renderOrders();
    fireEvent.click(await screen.findByRole('button', { name: '补单' }));
    const dialog = await findConfirmDialog();
    fireEvent.change(within(dialog).getByLabelText('已核对实付金额（元）'), { target: { value: '10' } });
    const form = within(dialog).getByRole('button', { name: '确认补单并入账' }).closest('form');
    if (!form) throw new Error('Settlement form missing');
    act(() => { fireEvent.submit(form); fireEvent.submit(form); });
    expect(apiMock.completeOrder).toHaveBeenCalledTimes(1);
    expect(apiMock.completeOrder).toHaveBeenCalledWith('TOPUP-PENDING-1', { paid_cents: 1000 });
    await act(async () => resolve({ success: true, data: { ...pendingOrder, status: 'paid' } }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('同笔订单已入账回执不会显示新入账', async () => {
    apiMock.completeOrder.mockResolvedValue({ success: true, already_paid: true, data: { ...pendingOrder, status: 'paid' } });
    renderOrders();
    fireEvent.click(await screen.findByRole('button', { name: '补单' }));
    const dialog = await findConfirmDialog();
    fireEvent.change(within(dialog).getByLabelText('已核对实付金额（元）'), { target: { value: '10' } });
    fireEvent.change(within(dialog).getByLabelText('人工核对原因'), { target: { value: '已' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认补单并入账' }));
    await waitFor(() => expect(toastAdd).toHaveBeenCalledWith('订单已入账，未重复入账', 'success'));
    expect(apiMock.completeOrder).toHaveBeenCalledWith('TOPUP-PENDING-1', { paid_cents: 1000, reason: '已' });
  });

  it('重试已保存的人工确认时不回传内部参考号或默认备注', async () => {
    apiMock.listOrders.mockImplementation(() => okList([{
      ...pendingOrder,
      manual_evidence: {
        reference: 'internal-order:TOPUP-PENDING-1',
        reason: 'Administrator confirmed receipt',
        paid_cents: 1000,
        admin_id: 'fixture-admin',
      },
    }]));
    renderOrders();
    fireEvent.click(await screen.findByRole('button', { name: '补单' }));
    const dialog = await findConfirmDialog();
    expect(within(dialog).getByLabelText<HTMLInputElement>('支付交易参考号').value).toBe('');
    expect(within(dialog).getByLabelText<HTMLInputElement>('已核对实付金额（元）').value).toBe('10.00');
    fireEvent.click(within(dialog).getByRole('button', { name: '确认补单并入账' }));
    await waitFor(() => expect(apiMock.completeOrder).toHaveBeenCalledWith('TOPUP-PENDING-1', { paid_cents: 1000 }));
  });

  async function fillManualOrder(): Promise<HTMLElement> {
    renderOrders();
    fireEvent.click(await screen.findByRole('button', { name: '创建订单' }));
    const dialog = await findConfirmDialog();
    const submit = within(dialog).getByRole<HTMLButtonElement>('button', { name: '创建待支付订单' });
    expect(submit.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('搜索用户'), { target: { value: 'test@example.test' } });
    fireEvent.click(await within(dialog).findByRole('button', { name: /tester.*test@example.test/ }));
    expect(apiMock.listUsers).toHaveBeenCalledWith({ page: 1, size: 10, keyword: 'test@example.test', identity_only: 'true' });
    const amount = within(dialog).getByLabelText('订单金额（人民币元）');
    fireEvent.change(amount, { target: { value: '1.25' } });
    expect(submit.disabled).toBe(true);
    fireEvent.change(amount, { target: { value: '10' } });
    return dialog;
  }

  it('手工建单明确选用户和整数金额，不调用补单入账', async () => {
    const dialog = await fillManualOrder();
    apiMock.getOrderDetail.mockImplementation(() => ok({ ...pendingOrder, trade_no: 'MANUAL-1', payment_method: 'manual' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '创建待支付订单' }));
    await waitFor(() => expect(apiMock.listOrders).toHaveBeenCalledTimes(2));
    expect(apiMock.createManualOrder).toHaveBeenCalledWith({
      user_id: 'u-1', amount: 10, request_id: expect.stringMatching(/^[0-9a-f-]{36}$/i),
    }, expect.any(AbortSignal));
    expect(apiMock.completeOrder).not.toHaveBeenCalled();
    expect(toastAdd).toHaveBeenCalledWith('待支付订单已创建', 'success');
    expect(await screen.findByRole('dialog', { name: '充值订单详情' })).toBeTruthy();
  });

  it('业务员用邮箱筛订单、用备注搜订单，列表和详情不显示内部 ID', async () => {
    const row = { ...pendingOrder, remark: '线下续费' };
    apiMock.listOrders.mockImplementation(() => okList([row]));
    apiMock.getOrderDetail.mockImplementation(() => ok(row));
    renderOrders();
    await screen.findByRole('button', { name: 'TOPUP-PENDING-1' });
    fireEvent.change(screen.getByLabelText('按邮箱或用户名筛选'), { target: { value: ' example.test ' } });
    fireEvent.change(screen.getByLabelText('搜索充值订单'), { target: { value: ' 线下续费 ' } });
    await waitFor(() => expect(apiMock.listOrders).toHaveBeenLastCalledWith(expect.objectContaining({
      page: 1, account: 'example.test', keyword: '线下续费',
    })));
    expect(screen.queryByText('u-1')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'TOPUP-PENDING-1' }));
    const dialog = await screen.findByRole('dialog', { name: '充值订单详情' });
    expect(within(dialog).getByText('tester · test@example.test')).toBeTruthy();
    expect(within(dialog).getByText('线下续费')).toBeTruthy();
    expect(within(dialog).queryByText('u-1')).toBeNull();
  });

  it('详情用持久入账凭证提示已到账待更新，不会以订单应付冒充实付', async () => {
    apiMock.getOrderDetail.mockResolvedValue({
      success: true,
      data: {
        ...pendingOrder, credited_quota: null, recorded_paid_amount: null,
        wallet_check: { status: 'credited_pending', receipt_quota: '9007199254740993' },
      },
    });
    renderOrders();
    fireEvent.click(await screen.findByRole('button', { name: 'TOPUP-PENDING-1' }));
    const dialog = await screen.findByRole('dialog', { name: '充值订单详情' });
    expect(await within(dialog).findByText('额度已入账，订单尚未更新。请勿再次收款。')).toBeTruthy();
    expect(within(dialog).getByText(/9,007,199,254,740,993/)).toBeTruthy();
    expect(within(dialog).getByText('未确认')).toBeTruthy();
    expect(apiMock.completeOrder).not.toHaveBeenCalled();
  });

  it('订单备注可记录，手工建单界面不显示内部 ID', async () => {
    const dialog = await fillManualOrder();
    expect(within(dialog).getByText('tester · test@example.test')).toBeTruthy();
    expect(within(dialog).queryByText(/u-1/)).toBeNull();
    fireEvent.change(within(dialog).getByLabelText('订单备注（可选）'), { target: { value: ' 续费说明 ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '创建待支付订单' }));
    await waitFor(() => expect(apiMock.createManualOrder).toHaveBeenCalledWith(expect.objectContaining({
      user_id: 'u-1', remark: '续费说明',
    }), expect.any(AbortSignal)));
  });

  it('手工建单响应中断时保留输入并用相同请求编号重试', async () => {
    apiMock.createManualOrder.mockRejectedValueOnce(new Error('网络连接失败'));
    const dialog = await fillManualOrder();
    fireEvent.click(within(dialog).getByRole('button', { name: '创建待支付订单' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('网络连接失败');
    expect(within(dialog).getByLabelText<HTMLInputElement>('订单金额（人民币元）').value).toBe('10');
    expect(toastAdd).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '重试建单' }));
    await waitFor(() => expect(apiMock.createManualOrder).toHaveBeenCalledTimes(2));
    expect(apiMock.createManualOrder.mock.calls[0][0]).toEqual(apiMock.createManualOrder.mock.calls[1][0]);
  });

  it('明确的建单冲突解除表单锁定并允许新编号重试', async () => {
    apiMock.createManualOrder.mockRejectedValueOnce(Object.assign(new Error('请求编号冲突'), { status: 409 }));
    const dialog = await fillManualOrder();
    fireEvent.click(within(dialog).getByRole('button', { name: '创建待支付订单' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('请求编号冲突');
    const amount = within(dialog).getByLabelText<HTMLInputElement>('订单金额（人民币元）');
    expect(amount.disabled).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: '创建待支付订单' }));
    await waitFor(() => expect(apiMock.createManualOrder).toHaveBeenCalledTimes(2));
    expect(apiMock.createManualOrder.mock.calls[0][0].request_id)
      .not.toBe(apiMock.createManualOrder.mock.calls[1][0].request_id);
  });

  it('归档：二次确认后归档并刷新列表', async () => {
    renderOrders();
    await screen.findByRole('button', { name: pendingOrder.trade_no });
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
    await screen.findByRole('button', { name: pendingOrder.trade_no });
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
    await screen.findByRole('button', { name: pendingOrder.trade_no }); // 充值 Tab 先就绪（正控：页面已挂载）

    fireEvent.click(screen.getByRole('tab', { name: '订阅订单' }));
    await screen.findByText('SUB-1');

    fireEvent.click(screen.getByRole('button', { name: '取消订阅' }));
    const dialog = await findConfirmDialog();
    expect(within(dialog).getByText(/确认取消用户 subscriber · sub@example.test 的「专业版」订阅/)).toBeTruthy();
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
    await screen.findByRole('button', { name: pendingOrder.trade_no });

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


describe('订单管理：订单号在列表简写，操作保留完整编号', () => {
  it.each([
    { tab: '充值订单', orderNo: 'USR123456789NOxyz', visible: 'USR1234567…', topup: true },
    { tab: '订阅订单', orderNo: 'SUB765432198NOabc', visible: 'SUB7654321…', topup: false },
  ])('$tab 显示简写但以完整编号打开详情', async ({ tab, orderNo, visible, topup }) => {
    const detailApi = topup ? apiMock.getOrderDetail : apiMock.adminGetSubscriptionOrder;
    if (topup) {
      const row = { ...pendingOrder, trade_no: orderNo };
      apiMock.listOrders.mockImplementation(() => okList([row]));
      detailApi.mockImplementation(() => ok(row));
    } else {
      const row = { ...paidSubOrder, order_no: orderNo };
      apiMock.adminListSubscriptionOrders.mockImplementation(() => okList([row, paidSubOrder]));
      detailApi.mockImplementation(() => ok(row));
    }
    renderOrders();
    fireEvent.click(screen.getByRole('tab', { name: tab }));
    const button = await screen.findByRole('button', { name: orderNo });
    expect(button.textContent).toBe(visible);
    expect(button.getAttribute('title')).toBe(orderNo);
    if (!topup) expect(screen.getByRole('button', { name: 'SUB-1' }).textContent).toBe('SUB-1');
    fireEvent.click(button);
    expect(detailApi).toHaveBeenCalledWith(orderNo);
    expect(within(await screen.findByRole('dialog')).getByText(orderNo)).toBeTruthy();
  });
});

describe('订单管理：筛选参数契约', () => {
  it('充值订单状态与账号筛选会发送到后端，并可重置高级筛选', async () => {
    renderOrders();
    await screen.findByRole('button', { name: pendingOrder.trade_no });
    fireEvent.change(screen.getByLabelText('按邮箱或用户名筛选'), { target: { value: '  test@example.test ' } });
    fireEvent.change(screen.getByLabelText('充值订单状态筛选'), { target: { value: 'archived' } });
    await waitFor(() => expect(apiMock.listOrders).toHaveBeenLastCalledWith(expect.objectContaining({
      page: 1, account: 'test@example.test', status: 'archived',
    })));
    fireEvent.click(screen.getByRole('button', { name: '重置高级筛选' }));
    await waitFor(() => expect(apiMock.listOrders).toHaveBeenLastCalledWith(expect.objectContaining({
      page: 1, account: 'test@example.test', status: '',
    })));
  });

  it('订阅订单类型、状态与账号筛选会发送到后端', async () => {
    renderOrders();
    fireEvent.click(screen.getByRole('tab', { name: '订阅订单' }));
    await screen.findByText('SUB-1');
    const activePanel = screen.getAllByRole('tabpanel').find((panel) => !panel.hidden)!;
    fireEvent.click(within(activePanel).getByRole('button', { name: '续订' }));
    fireEvent.click(within(activePanel).getByRole('button', { name: '已取消' }));
    fireEvent.change(within(activePanel).getByLabelText('按邮箱或用户名筛选'), {
      target: { value: ' sub@example.test ' },
    });
    await waitFor(() => expect(apiMock.adminListSubscriptionOrders).toHaveBeenLastCalledWith(expect.objectContaining({
      page: 1, keyword: '', account: 'sub@example.test', order_type: 'renew', status: 'cancelled',
    })));
  });
});

describe('订单管理：移动端筛选', () => {
  function stubMobile(): void {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width: 767px'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }));
  }

  it('充值订单在窄屏把状态筛选放到主筛选栏，账号筛选保留在高级面板', async () => {
    stubMobile();
    try {
      renderOrders();
      const status = await screen.findByLabelText('充值订单状态筛选');
      expect(status.closest('.filter-disclosure-bar')).toBeTruthy();
      const account = screen.getByLabelText('按邮箱或用户名筛选');
      expect(account.closest('.filter-disclosure-panel')).toBeTruthy();
      const toggle = screen.getByRole('button', { name: '筛选' });
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      fireEvent.change(status, { target: { value: 'paid' } });
      await waitFor(() => expect(apiMock.listOrders).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'paid' })));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('订阅订单在窄屏把状态分段放到主筛选栏，类型与账号仍在高级面板', async () => {
    stubMobile();
    try {
      renderOrders();
      fireEvent.click(screen.getByRole('tab', { name: '订阅订单' }));
      await screen.findByText('SUB-1');
      const activePanel = screen.getAllByRole('tabpanel').find((panel) => !panel.hidden)!;
      const statusSeg = within(activePanel).getByRole('tablist', { name: '订单状态筛选' });
      expect(statusSeg.closest('.filter-disclosure-bar')).toBeTruthy();
      const typeSeg = within(activePanel).getByRole('tablist', { name: '订单类型筛选', hidden: true });
      expect(typeSeg.closest('.filter-disclosure-panel')).toBeTruthy();
      expect(within(activePanel).getByLabelText('按邮箱或用户名筛选').closest('.filter-disclosure-panel')).toBeTruthy();
      fireEvent.click(within(statusSeg).getByRole('button', { name: '已支付' }));
      await waitFor(() => expect(apiMock.adminListSubscriptionOrders).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 'paid' }),
      ));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
