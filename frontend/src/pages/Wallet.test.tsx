/**
 * Wallet 主路径失败态回归（审计 C 组 P1）。
 *
 * 缺陷形态：旧 `load()` 对 7 个请求全部 `.catch(()=>null)`，网络/后端故障被静默
 * 吞成 null，页面误报「暂未开通在线充值」，用户无从判断真因。
 *
 * 本测试钉住三件事（正控 + 反控）：
 *   ① 关键请求（getMe / getEpayInfo）rejected → 错误态 + 重试按钮，
 *      **绝不**显示「暂未开通在线充值」；
 *   ② 关键请求成功但 epay=null → 才显示「暂未开通在线充值」（正控，证明不是一刀切报错）；
 *   ③ 订单请求失败 → 订单卡错误态，不与「暂无订单」空态同现。
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, cleanup, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import i18n from 'i18next';
import { i18nReady } from '../i18n';
import { subscriptionOperationKey, tableColcfgKey } from '../lib/storage-keys';

const apiMock = vi.hoisted(() => ({
  getMe: vi.fn(),
  getEpayInfo: vi.fn(),
  myOrders: vi.fn(),
  getAffCode: vi.fn(),
  referralCashback: vi.fn(),
  checkinStatus: vi.fn(),
  subscriptionPlans: vi.fn(),
  subscriptionSelf: vi.fn(),
  topup: vi.fn(),
  topupAmount: vi.fn(),
  walletLedger: vi.fn(),
  redeem: vi.fn(),
  affTransfer: vi.fn(),
  doCheckin: vi.fn(),
  subscriptionBalancePay: vi.fn(),
}));

vi.mock('../api', () => ({ api: apiMock }));

const toastAdd = vi.fn();
vi.mock('../components/Toast', () => ({
  useToast: () => toastAdd,
  ToastProvider: ({ children }: { children: ReactElement }) => children,
}));

vi.mock('../components/WalletAutoRenew', () => ({ default: () => null }));

import Wallet from './Wallet';

function LocationProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return <>
    <output aria-label="当前地址">{location.pathname + location.search + location.hash}</output>
    <output aria-label="导航状态">{JSON.stringify(location.state)}</output>
    <button type="button" onClick={() => void navigate(-1)}>浏览器后退</button>
  </>;
}

const ok = <T,>(data: T) => Promise.resolve({ success: true, data });

function primeAllSuccess(): void {
  apiMock.getMe.mockReturnValue(ok({ id: 'wallet-user', email: 'u@example.com', quota: 1000 }));
  apiMock.getEpayInfo.mockReturnValue(ok({ enabled: true, price: 200, pay_methods: ['wxpay'] }));
  apiMock.myOrders.mockReturnValue(ok([]));
  apiMock.topupAmount.mockImplementation((amount) => ok({ amount, pay_money: amount, quota: amount * 200 }));
  apiMock.walletLedger.mockReturnValue(ok({ entries: [], next_cursor: null, available_quota: "1000", reserved_quota: "0", book_balance_quota: "1000", coverage: "recorded_only", reconciliation: "matched" }));
  apiMock.getAffCode.mockReturnValue(ok('AFF123'));
  apiMock.referralCashback.mockReturnValue(ok({ rate_percent: 5, total_quota: 0, count: 0, items: [] }));
  apiMock.checkinStatus.mockResolvedValue({ success: false, message: '签到功能未启用' });
  apiMock.subscriptionPlans.mockReturnValue(ok([]));
  apiMock.subscriptionSelf.mockReturnValue(ok([]));
}

beforeEach(async () => {
  // 等应用 i18n 初始化完成再切语言：`../i18n` 的 init 是异步的，
  // 若在 init 之前 changeLanguage，init 结束时会把语言改回自动检测值
  // （jsdom 下为 en），断言中文文案就会随机失败。
  await i18nReady;
  localStorage.setItem('i18n_lang', 'zh');
  localStorage.removeItem(subscriptionOperationKey('wallet-user'));
  localStorage.removeItem(subscriptionOperationKey('other-wallet-user'));
  await i18n.changeLanguage('zh');
  toastAdd.mockReset();
  Object.values(apiMock).forEach((fn) => fn.mockReset());
});

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('Wallet progressive read', () => {
  it('shows actual monthly check-in totals without publishing configured reward ranges', async () => {
    primeAllSuccess();
    apiMock.checkinStatus.mockReturnValue(ok({
      enabled: true, checked_today: false, completed_calls: 3, required_calls: 3, eligible: true, min_quota: 85, max_quota: 125, count: 2, month_total: 217,
    }));
    render(<MemoryRouter initialEntries={['/wallet']}><Wallet /></MemoryRouter>);
    await screen.findByRole('button', { name: '立即签到' });
    expect(screen.queryByText('奖励区间')).toBeNull();
    expect(screen.queryByText(/85.*125/)).toBeNull();
    expect(screen.getByText('217 额度')).toBeTruthy();
    expect(apiMock.doCheckin).not.toHaveBeenCalled();
  });


  it('shows owned available balance and a verified top-up quote while every optional section is pending', async () => {
    primeAllSuccess();
    apiMock.getMe.mockReturnValue(ok({ id: 'wallet-user', remaining: 380 }));
    for (const method of [apiMock.myOrders, apiMock.getAffCode, apiMock.checkinStatus,
      apiMock.subscriptionPlans, apiMock.subscriptionSelf]) {
      method.mockReturnValue(new Promise(() => {}));
    }
    render(<MemoryRouter initialEntries={['/wallet?tab=topup']}><Wallet /></MemoryRouter>);
    await screen.findByText('380 额度');
    await screen.findByText('2,000 额度');
    expect((screen.getByRole('button', { name: '前往支付' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText('每日签到')).toBeNull();
    expect(apiMock.checkinStatus).not.toHaveBeenCalled();
    expect(screen.queryByText('订阅套餐')).toBeNull();
    expect(screen.queryByText('我的订单 (0)')).toBeNull();
    expect(screen.queryByText('暂无订单')).toBeNull();
    expect(screen.queryByText('邀请链接暂不可用')).toBeNull();
    expect(apiMock.topup).not.toHaveBeenCalled();
  });

  it('does not let a late initial order response overwrite a newer payment-return refresh', async () => {
    primeAllSuccess();
    let finishInitial: (value: unknown) => void = () => { throw new Error('order request did not start'); };
    apiMock.myOrders.mockReturnValueOnce(new Promise((resolve) => { finishInitial = resolve; }));
    apiMock.myOrders.mockResolvedValueOnce({ success: true, data: [
      { id: 'fresh', trade_no: 'ORDER-after-refresh', amount: 10, money: 10, quota: 2000, status: 'paid' },
    ] });
    render(<MemoryRouter initialEntries={['/wallet?pay=success#wallet-orders']}><Wallet /></MemoryRouter>);
      await screen.findByText('已返回钱包。请先核对订单状态，不要重复支付。');
      expect(screen.queryByText('我的订单 (0)')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '刷新余额和订单' }));
      await screen.findByText('ORDER-after-refresh');
      await act(async () => finishInitial({ success: true, data: [] }));
      expect(screen.getByText('ORDER-after-refresh')).toBeTruthy();
      expect(screen.queryByText('暂无订单')).toBeNull();
      expect(apiMock.topup).not.toHaveBeenCalled();
  });
});

describe('Wallet 失败态（C 组 P1）', () => {
  it('getMe 失败 → 错误态 + 重试，且不误报「暂未开通在线充值」（反控）', async () => {
    primeAllSuccess();
    apiMock.getMe.mockReturnValue(Promise.reject(new Error('网络连接失败')));
    render(<MemoryRouter><Wallet /></MemoryRouter>);

    // load 依赖 t，i18n 资源异步就绪后 t 变化会触发一次重载（短暂回骨架屏）；
    // 用 waitFor 等最终错误态，而不是抓到中间态就断言。
    await waitFor(() => expect(screen.getByText(/钱包数据加载失败/)).toBeTruthy());
    expect(screen.getByText('重试')).toBeTruthy();
    expect(screen.queryByText('网络连接失败')).toBeNull();
    // 关键：不能把失败误报成「暂未开通在线充值」
    expect(screen.queryByText(/暂未开通在线充值/)).toBeNull();
  });

  it('getEpayInfo 失败 → 错误态，且不显示「暂未开通在线充值」', async () => {
    primeAllSuccess();
    apiMock.getEpayInfo.mockReturnValue(Promise.reject(new Error('500')));
    render(<MemoryRouter><Wallet /></MemoryRouter>);

    await waitFor(() => expect(screen.getByText(/钱包数据加载失败/)).toBeTruthy());
    expect(screen.queryByText(/暂未开通在线充值/)).toBeNull();
  });

  it('关键请求成功但 epay=null → 才显示「暂未开通在线充值」（正控）', async () => {
    primeAllSuccess();
    apiMock.getEpayInfo.mockReturnValue(ok(null));
    render(<MemoryRouter initialEntries={['/wallet?tab=topup']}><Wallet /></MemoryRouter>);

    await waitFor(() => expect(screen.getByText(/暂未开通在线充值/)).toBeTruthy());
    // 正常未启用场景不应出现重试错误态
    expect(screen.queryByText(/钱包数据加载失败/)).toBeNull();
  });

  it('订单失败 → 订单卡错误态，不与「暂无订单」同现', async () => {
    primeAllSuccess();
    apiMock.myOrders.mockReturnValue(Promise.reject(new Error('orders down')));
    render(<MemoryRouter initialEntries={['/wallet?tab=bills']}><Wallet /></MemoryRouter>);

    await waitFor(() => expect(screen.getByText(/订单加载失败/)).toBeTruthy());
    expect(screen.queryByText('暂无订单')).toBeNull();
  });

  it.each([
    { success: false, data: [] },
    { success: true, data: null },
  ])('接口未提供可用订单时不显示为零笔：%j', async (response) => {
    primeAllSuccess();
    apiMock.myOrders.mockResolvedValue(response);
    render(<MemoryRouter initialEntries={['/wallet?tab=bills']}><Wallet /></MemoryRouter>);
    await screen.findByText(/订单加载失败/);
    expect(screen.queryByText('暂无订单')).toBeNull();
    expect(screen.queryByText('我的订单 (0)')).toBeNull();
    apiMock.myOrders.mockReturnValue(ok([]));
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('暂无订单')).toBeTruthy();
  });

  it('区分额度用完、未开始、不限余额与未知状态，并在页面停留时更新到期', async () => {
    const now = 1_800_000_000;
    primeAllSuccess();
    vi.useFakeTimers();
    vi.setSystemTime(now * 1000);
    const row = (name: string, used: number, total: number, extra = {}) => ({
      id: `test-${name}`, plan_id: name, plan_name: name, status: 'active', start_time: now - 60,
      end_time: now + 10, amount_total: total, amount_used: used, next_reset_time: 0, ...extra,
    });
    apiMock.subscriptionSelf.mockReturnValue(ok([
      row('Pro 额度耗尽', 10, 10, { amount_reserved: 0 }),
      row('暂时预占', 10, 10, { amount_reserved: 3 }),
      row('不限用量', 999, 0),
      row('Plus 待生效', 0, 10, { start_time: now + 5 }),
      row('异常订阅', 0, 10, { status: 'other' }),
    ]));
    render(<MemoryRouter initialEntries={['/wallet?tab=subscriptions']}><Wallet /></MemoryRouter>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const status = (name: string, text: string) => {
      const tr = screen.getByText(name).closest('tr');
      if (!tr) throw new Error('missing subscription row');
      expect(within(tr).getByText(text)).toBeTruthy();
    };
    status('Pro 额度耗尽', '额度已用完');
    status('暂时预占', '暂无可用额度');
    status('不限用量', '生效中');
    expect(screen.queryByText('Plus 待生效')).toBeNull();
    const packTable = screen.getByRole('table', { name: '当前套餐额度包' });
    fireEvent.click(screen.getByRole('button', { name: /其他订阅记录/ }));
    status('Plus 待生效', '未开始');
    status('异常订阅', '状态未知');
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    status('Plus 待生效', '生效中');
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(packTable.isConnected).toBe(false);
    expect(screen.getByText('当前没有有效套餐额度包。')).toBeTruthy();
    status('不限用量', '已到期');
    status('Pro 额度耗尽', '已到期');
    expect(apiMock.subscriptionBalancePay).not.toHaveBeenCalled();
  });

  it.each(['overview', 'subscriptions'])('shows separate current balances for overlapping purchases in %s', async (tab) => {
    const now = 1_800_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(now * 1000);
    primeAllSuccess();
    const sold = (id: string, name: string, end: number, used: number, extra = {}) => ({
      id, plan_id: name, plan_name: name, status: 'active', billing_mode: 'token',
      start_time: now - 10, end_time: end, amount_total: 6000, amount_used: used, next_reset_time: 0, ...extra,
    });
    apiMock.subscriptionSelf.mockReturnValue(ok([
      sold('pro-next', 'Pro', now + 86400, 1000, { amount_total: 12000, amount_reserved: 200 }),
      sold('plus-b', 'Plus', now + 60, 5900, { amount_reserved: 0 }),
      sold('plus-a', 'Plus', now + 60, 100, { amount_reserved: 20 }),
      sold('legacy', '月卡', now + 1, 5, { billing_mode: 'count' }),
      sold('past', '旧包', now, 100),
      sold('foreign', '其他用户额度包', now + 120, 100, { user_id: 'different-user' }),
      sold('cancel', '取消包', now + 120, 0, { status: 'cancelled' }),
    ]));
    render(<MemoryRouter initialEntries={[`/wallet?tab=${tab}`]}><Wallet /></MemoryRouter>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const table = screen.getByRole('table', { name: '当前套餐额度包' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.querySelector('code')?.textContent)).toEqual(['legacy', 'plus-a', 'plus-b', 'pro-next']);
    expect(rows.map((r) => r.querySelector('td')?.textContent)).toEqual(['5,995 额度', '5,900 额度', '100 额度', '11,000 额度']);
    expect(rows[0].textContent).toContain('按次计费');
    expect(rows[0].textContent).toContain('已用（含预占）：5 额度');
    expect(rows[1].textContent).toContain('已结算用量：80 额度');
    expect(rows[1].textContent).toContain('预占额度：20 额度');
    expect(rows[2].textContent).toContain('预占额度：0 额度');
    expect(rows[3].textContent).toContain('已结算用量：800 额度');
    expect(rows[1].textContent).toContain(new Date((now + 60) * 1000).toLocaleString('zh-CN'));
    expect(within(table).queryByText('旧包')).toBeNull();
    expect(within(table).queryByText('取消包')).toBeNull();
    expect(screen.queryByText('其他用户额度包')).toBeNull();
    expect(screen.getByText('部分旧额度包未提供预占拆分，其中的「已用（含预占）」可能包含在途预占。')).toBeTruthy();
    expect(screen.getByText('钱包可用额度')).toBeTruthy();
    expect(apiMock.subscriptionBalancePay).not.toHaveBeenCalled();
  });

  it('keeps server wallet available separate from active packs and excludes expired packs', async () => {
    const now = 1_800_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(now * 1000);
    primeAllSuccess();
    apiMock.getMe.mockReturnValue(ok({
      id: 'wallet-user', email: 'u@example.com', quota: 2000, used_quota: 100,
      remaining: 99999,
      wallet_balance: { available_quota: '750', reserved_quota: '20' },
    }));
    apiMock.subscriptionSelf.mockReturnValue(ok([
      {
        id: 'active-zero', plan_id: 'plus', plan_name: 'Plus', status: 'active', billing_mode: 'token',
        start_time: now - 10, end_time: now + 3600, amount_total: 6000, amount_used: 0,
        amount_reserved: 0, next_reset_time: 0,
      },
      {
        id: 'active-legacy', plan_id: 'old', plan_name: '旧按次月卡', status: 'active', billing_mode: 'count',
        start_time: now - 10, end_time: now + 3600, amount_total: 1000, amount_used: 100, next_reset_time: 0,
      },
      {
        id: 'expired', plan_id: 'expired', plan_name: '已过期包', status: 'active', billing_mode: 'token',
        start_time: now - 7200, end_time: now - 1, amount_total: 5000, amount_used: 0,
        amount_reserved: 0, next_reset_time: 0,
      },
    ]));
    render(<MemoryRouter initialEntries={['/wallet?tab=subscriptions']}><Wallet /></MemoryRouter>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('钱包可用额度')).toBeTruthy();
    expect(screen.getByText('750 额度')).toBeTruthy();
    const table = screen.getByRole('table', { name: '当前套餐额度包' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.querySelector('code')?.textContent)).toEqual(['active-legacy', 'active-zero']);
    expect(rows[0].textContent).toContain('已用（含预占）：100 额度');
    expect(rows[1].textContent).toContain('预占额度：0 额度');
    expect(within(table).queryByText('已过期包')).toBeNull();
    expect(screen.getByText('每笔额度单独列出，按到期时间排列，不计入钱包余额；已过期额度包不计入当前可用额度，也不显示为当前额度包。')).toBeTruthy();
    expect(screen.getByText('部分旧额度包未提供预占拆分，其中的「已用（含预占）」可能包含在途预占。')).toBeTruthy();
    expect(screen.getByRole('button', { name: /其他订阅记录（1）/ })).toBeTruthy();
    expect(apiMock.subscriptionBalancePay).not.toHaveBeenCalled();
  });

  it('签到读取失败只在概览签到卡显示，不影响钱包', async () => {
    primeAllSuccess();
    apiMock.checkinStatus.mockRejectedValue(new Error('checkin down'));
    render(<MemoryRouter initialEntries={['/wallet']}><Wallet /></MemoryRouter>);
    expect(await screen.findByText('无法读取签到状态。')).toBeTruthy();
    expect(screen.queryByText(/钱包数据加载失败/)).toBeNull();
    expect(apiMock.doCheckin).not.toHaveBeenCalled();
  });

  it('does not send a wallet check-in at 2/3; focus refresh can enable one explicit claim', async () => {
    primeAllSuccess();
    const status = (completed: number, checked = false) => ok({
      enabled: true, checked_today: checked, completed_calls: completed, required_calls: 3, eligible: completed >= 3,
    });
    apiMock.checkinStatus.mockImplementationOnce(() => status(2)).mockImplementationOnce(() => status(3))
      .mockImplementation(() => status(3, true));
    apiMock.doCheckin.mockReturnValue(ok({ quota_awarded: 117 }));
    render(<MemoryRouter initialEntries={['/wallet']}><Wallet /></MemoryRouter>);
    const locked = await screen.findByRole<HTMLButtonElement>('button', { name: '立即签到' });
    expect(locked.disabled).toBe(true);
    expect(await screen.findByText('成功调用 2/3 次')).toBeTruthy();
    fireEvent.click(locked);
    expect(apiMock.doCheckin).not.toHaveBeenCalled();
    fireEvent.focus(window);
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: '立即签到' }).disabled).toBe(false));
    expect(apiMock.doCheckin).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '立即签到' }));
    expect((await screen.findByRole<HTMLButtonElement>('button', { name: '今日已签' })).disabled).toBe(true);
    expect(apiMock.doCheckin).toHaveBeenCalledTimes(1);
  });
});

describe('Wallet payment return', () => {
  it('treats the return as a hint and refreshes owned balance/orders without starting another payment', async () => {
    primeAllSuccess();
    render(<MemoryRouter initialEntries={[{
      pathname: '/wallet', search: '?pay=success&source=test', hash: '#wallet-orders', state: { walletTest: true },
    }]}><Wallet /><LocationProbe /></MemoryRouter>);
      await screen.findByText('已返回钱包。请先核对订单状态，不要重复支付。');
      expect(screen.getByLabelText('当前地址').textContent).toBe('/wallet?source=test#wallet-orders');
      expect(screen.getByLabelText('导航状态').textContent).toBe(JSON.stringify({ walletTest: true }));
      expect(toastAdd).not.toHaveBeenCalledWith('充值成功，额度已到账');

      apiMock.myOrders.mockRejectedValueOnce(new Error('test order read error'));
      fireEvent.click(screen.getByRole('button', { name: '刷新余额和订单' }));
      await screen.findByText('暂时无法刷新余额或订单。请重试，先不要重复支付。');
      fireEvent.click(screen.getByRole('button', { name: '刷新余额和订单' }));
      await screen.findByText('已刷新余额和订单。请核对本次订单状态。');
      expect(apiMock.getMe).toHaveBeenCalledTimes(3);
      expect(apiMock.myOrders).toHaveBeenCalledTimes(3);
      expect(apiMock.getEpayInfo).toHaveBeenCalledTimes(1);
      expect(apiMock.topup).not.toHaveBeenCalled();
  });
});


it('显示服务端精确试算，报价失效后不继续支付', async () => {
  primeAllSuccess();
  apiMock.topupAmount.mockResolvedValueOnce({ success: true, data: { amount: 10, pay_money: 7.51, quota: 2199 } });
  apiMock.topupAmount.mockResolvedValueOnce({ success: true, data: { amount: 10, pay_money: 8, quota: 2222 } });
  apiMock.topup.mockRejectedValueOnce(Object.assign(new Error('quote changed'), { status: 409 }));
  render(<MemoryRouter initialEntries={['/wallet?tab=topup']}><Wallet /></MemoryRouter>);
  await screen.findByText('2,199 额度');
  fireEvent.click(screen.getByRole('button', { name: '前往支付' }));
  await waitFor(() => expect(apiMock.topup).toHaveBeenCalledWith(10, 'wxpay', {
    pay_money_cents: 751, quota: 2199,
  }));
  await screen.findByText('充值试算已变化，请确认新的实付与到账额度。');
  await screen.findByText('2,222 额度');
  expect(apiMock.topup).toHaveBeenCalledTimes(1);
});

it('不用旧报价提交小数金额；支付未配置时仍可查个人额度', async () => {
  primeAllSuccess();
  apiMock.getMe.mockReturnValue(ok({ email: 'u@example.com', quota: 1000, used_quota: 500, remaining: 380 }));
  const { unmount } = render(<MemoryRouter initialEntries={['/wallet?tab=topup']}><Wallet /></MemoryRouter>);
  await screen.findByText('380 额度');
  const amountInput = screen.getByRole('spinbutton', { name: '充值金额（元）' });
  fireEvent.change(amountInput, { target: { value: '10.5' } });
  expect((screen.getByRole('button', { name: '前往支付' }) as HTMLButtonElement).disabled).toBe(true);
  expect(apiMock.topup).not.toHaveBeenCalled();
  unmount();
  apiMock.getEpayInfo.mockReturnValue(ok(null));
  render(<MemoryRouter initialEntries={['/wallet?tab=topup']}><Wallet /></MemoryRouter>);
  await screen.findByText('380 额度');
  expect(screen.getByText(/暂未开通在线充值/)).toBeTruthy();
});

describe('Wallet subscription purchase operation', () => {
  const operationKey = subscriptionOperationKey('wallet-user');
  const firstPlan = { id: 'monthly', name: '月度方案', price: 10, allow_balance_pay: true };
  const secondPlan = { id: 'annual', name: '年度方案', price: 100, allow_balance_pay: true };
  const unresolved = '暂时无法确认订阅购买结果。请使用原操作继续核对，不要发起新购买。';

  function primePurchase(): void {
    primeAllSuccess();
    apiMock.subscriptionPlans.mockReturnValue(ok([firstPlan, secondPlan]));
  }

  async function startFirstPlan(): Promise<void> {
    const [buy] = await screen.findAllByRole('button', { name: '余额购买' });
    await waitFor(() => expect((buy as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(buy);
    expect(await screen.findByText(/预计扣除钱包额度：/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认购买' }));
  }

  async function retryOriginal(): Promise<void> {
    const retry = await screen.findByRole('button', { name: '继续核对原订阅购买' });
    await waitFor(() => expect((retry as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(retry);
    fireEvent.click(screen.getByRole('button', { name: '确认继续' }));
  }

  it('writes the operation before the first mutation, survives reload and retries the same plan when it is no longer listed', async () => {
    primePurchase();
    let originalId = '';
    apiMock.subscriptionBalancePay.mockImplementationOnce((plan: string, op: string) => {
      originalId = op;
      expect(JSON.parse(localStorage.getItem(operationKey) ?? '')).toEqual({ plan_id: plan, operation_id: op });
      return Promise.reject(Object.assign(new Error('ambiguous server failure'), { status: 503 }));
    });
    const first = render(<MemoryRouter initialEntries={['/wallet?tab=subscriptions']}><Wallet /></MemoryRouter>);
    await startFirstPlan();
    await screen.findByText(unresolved);
    expect(originalId).toMatch(/^[0-9a-f-]{36}$/);
    expect(toastAdd).not.toHaveBeenCalledWith('订阅购买成功');

    first.unmount();
    apiMock.subscriptionPlans.mockReturnValue(ok([secondPlan]));
    apiMock.subscriptionBalancePay
      .mockRejectedValueOnce(new DOMException('deadline exceeded', 'AbortError'))
      .mockResolvedValueOnce({
        success: true, operation_id: originalId, data: { id: 'subscription-1', plan_id: 'monthly', user_id: 'wallet-user' },
      });
    render(<MemoryRouter initialEntries={['/wallet?tab=subscriptions']}><Wallet /></MemoryRouter>);
    expect((await screen.findByRole('button', { name: '余额购买' }) as HTMLButtonElement).disabled).toBe(true);
    await retryOriginal();
    await screen.findByText(unresolved);
    expect(JSON.parse(localStorage.getItem(operationKey) ?? '').operation_id).toBe(originalId);
    expect(toastAdd).not.toHaveBeenCalledWith('订阅购买成功');
    await retryOriginal();
    await waitFor(() => expect(toastAdd).toHaveBeenCalledWith('订阅购买成功'));
    const attempts = apiMock.subscriptionBalancePay.mock.calls;
    expect(attempts.map((args) => args.slice(0, 2))).toEqual([
      ['monthly', originalId],
      ['monthly', originalId],
      ['monthly', originalId],
    ]);
    expect(localStorage.getItem(operationKey)).toBeNull();
  });

  it('does not clear or display success for an unrelated response or a 409 conflict', async () => {
    primePurchase();
    apiMock.subscriptionBalancePay
      .mockResolvedValueOnce({
        success: true, operation_id: 'different-operation', data: { id: 'another-sub', plan_id: 'monthly' },
      })
      .mockRejectedValueOnce(Object.assign(new Error('already pending'), { status: 409 }));
    render(<MemoryRouter initialEntries={['/wallet?tab=subscriptions']}><Wallet /></MemoryRouter>);
    await startFirstPlan();
    await screen.findByText(unresolved);
    const original = localStorage.getItem(operationKey);
    expect(original).toBeTruthy();
    await retryOriginal();
    await screen.findByText(/订阅操作与服务器记录冲突/);
    expect(localStorage.getItem(operationKey)).toBe(original);
    expect(toastAdd).not.toHaveBeenCalledWith('订阅购买成功');
  });

  it.each([
    '余额不足',
    '同一套餐仍有未到期且可用的额度，请在用尽或到期后再购买',
    '同一套餐仍有待结算的请求，暂时不能确认额度已用尽',
  ])('clears a rejected pre-debit operation, allowing a newly confirmed purchase (%s)', async (message) => {
    primePurchase();
    apiMock.subscriptionBalancePay.mockRejectedValueOnce(
      Object.assign(new Error(message), { status: 400 }),
    );
    render(<MemoryRouter initialEntries={['/wallet?tab=subscriptions']}><Wallet /></MemoryRouter>);
    await startFirstPlan();
    await screen.findByText(message);
    expect(localStorage.getItem(operationKey)).toBeNull();
    expect(toastAdd).not.toHaveBeenCalledWith('订阅购买成功');
    await waitFor(() => expect((screen.getAllByRole('button', { name: '余额购买' })[0] as HTMLButtonElement).disabled).toBe(false));
  });

  it('does not submit under a different verified account or without durable browser storage', async () => {
    primePurchase();
    render(<MemoryRouter initialEntries={['/wallet?tab=subscriptions']}><Wallet /></MemoryRouter>);
    await screen.findByText('月度方案');
    apiMock.getMe.mockReturnValueOnce(ok({ id: 'other-wallet-user' }));
    await startFirstPlan();
    await screen.findByText('无法核对当前账户，未提交订阅购买。请刷新钱包后重试。');
    expect(apiMock.subscriptionBalancePay).not.toHaveBeenCalled();
    expect(localStorage.getItem(operationKey)).toBeNull();

    const realSetItem = Storage.prototype.setItem;
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === operationKey) throw new DOMException('storage disabled', 'QuotaExceededError');
      return realSetItem.call(this, key, value);
    });
    try {
      await startFirstPlan();
      await screen.findByText(/无法保存订阅购买记录/);
      expect(apiMock.subscriptionBalancePay).not.toHaveBeenCalled();
      expect(localStorage.getItem(operationKey)).toBeNull();
    } finally {
      write.mockRestore();
    }
  });
});

describe('Wallet referral program and top-up cashback', () => {
  it('displays the actual invite URL and keeps registration rewards separate from credited cashback', async () => {
    primeAllSuccess();
    apiMock.getMe.mockReturnValue(ok({ id: 'wallet-user', aff_count: 3, aff_quota: 7, aff_history_quota: 12 }));
    apiMock.getAffCode.mockReturnValue(ok('AFF+/'));
    apiMock.referralCashback.mockReturnValue(ok({
      rate_percent: 5, count: 1, total_quota: 123,
      items: [{ created_at: 1700000000, invitee: 'u***@e***', paid_cents: 1249, cashback_quota: 123 }],
    }));
    render(<MemoryRouter initialEntries={['/wallet?tab=referrals']}><Wallet /></MemoryRouter>);

    expect(await screen.findByText(`${window.location.origin}/register?aff=AFF%2B%2F`)).toBeTruthy();
    expect(screen.getByText('待领取奖励').nextElementSibling?.textContent).toBe('7 额度');
    expect(screen.getByText('累计注册奖励').nextElementSibling?.textContent).toBe('12 额度');
    expect(screen.getByText('已邀请人数').nextElementSibling?.textContent).toBe('3');
    const program = screen.getByRole('heading', { name: '邀请计划' }).closest('.card');
    expect(program?.contains(await screen.findByRole('table', { name: '最近返现记录' }))).toBe(true);
    expect(program?.textContent).toContain('符合条件的充值');
    expect(program?.textContent).not.toContain('人民币');
    expect(program?.contains(screen.getByText('待领取奖励'))).toBe(true);
    expect(screen.getByText('返现比例').nextElementSibling?.textContent).toBe('5%');
    expect(screen.getByText('累计返现').nextElementSibling?.textContent).toBe('123 额度');
    expect(screen.getByText('返现次数').nextElementSibling?.textContent).toBe('1');
    expect(screen.getByRole('cell', { name: 'u***@e***' })).toBeTruthy();
    expect(screen.getByRole('cell', { name: '¥12.49' })).toBeTruthy();
    expect(screen.getByRole('cell', { name: '123 额度' })).toBeTruthy();
  });

  it('shows loading and failed fetch as distinct states, never as zero cashback, then retries only cashback', async () => {
    primeAllSuccess();
    let reject!: (reason: Error) => void;
    apiMock.referralCashback.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    render(<MemoryRouter initialEntries={['/wallet?tab=referrals']}><Wallet /></MemoryRouter>);

    expect(await screen.findByText('正在加载返现记录…')).toBeTruthy();
    expect(screen.queryByText('暂无返现记录')).toBeNull();
    expect(screen.queryByText('5%')).toBeNull();
    reject(new Error('offline'));
    expect(await screen.findByText('返现数据暂时无法加载')).toBeTruthy();
    expect(screen.queryByText('暂无返现记录')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试返现记录' }));
    expect(await screen.findByText('暂无返现记录')).toBeTruthy();
    expect(apiMock.referralCashback).toHaveBeenCalledTimes(2);
    expect(apiMock.getMe).toHaveBeenCalledTimes(1);
  });

  it('cannot copy an ordinary registration link pretending to be an invite after an API failure', async () => {
    primeAllSuccess();
    apiMock.getAffCode.mockResolvedValue({ success: false, data: 'not-a-valid-code' });
    apiMock.referralCashback.mockResolvedValue({ success: true, data: { rate_percent: 5 } });
    render(<MemoryRouter initialEntries={['/wallet?tab=referrals']}><Wallet /></MemoryRouter>);

    expect(await screen.findByText('邀请链接暂不可用')).toBeTruthy();
    expect((screen.getByRole('button', { name: '复制邀请链接' }) as HTMLButtonElement).disabled).toBe(true);
    expect(await screen.findByText('返现数据暂时无法加载')).toBeTruthy();
    expect(screen.queryByText('暂无返现记录')).toBeNull();
  });
});

describe('Wallet compact transaction histories', () => {
  it('shows the newest five recharge orders, preserves the total, and links to the full page', async () => {
    primeAllSuccess();
    apiMock.myOrders.mockReturnValue(ok(Array.from({ length: 7 }, (_, i) => ({
      trade_no: `TOPUP-RECENT-${i + 1}`, create_time: 1780000000 - i,
    }))));
    render(<MemoryRouter initialEntries={['/wallet?tab=bills']}><Wallet /></MemoryRouter>);

    expect(await screen.findByText('我的订单 (7)')).toBeTruthy();
    for (let i = 1; i <= 5; i += 1) {
      expect(screen.getByText(`TOPUP-RECENT-${i}`)).toBeTruthy();
    }
    expect(screen.queryByText('TOPUP-RECENT-6')).toBeNull();
    expect(screen.queryByText('TOPUP-RECENT-7')).toBeNull();
    expect(screen.getByRole('link', { name: '查看全部订单' }).getAttribute('href')).toBe('/my-orders');
  });

  it('retains column preferences across wallet tabs without refetching or starting payment', async () => {
    const storageKey = tableColcfgKey('wallet-orders');
    localStorage.removeItem(storageKey);
    try {
      primeAllSuccess();
      apiMock.myOrders.mockReturnValue(ok([{ trade_no: 'TOPUP-PREFERENCES', money: 12, status: 'paid' }]));
      render(<MemoryRouter initialEntries={['/wallet?tab=bills']}><Wallet /></MemoryRouter>);

      await screen.findByText('TOPUP-PREFERENCES');
      const cardTitle = screen.getByText('我的订单 (1)');
      expect(cardTitle.id).toBe('wallet-orders');
      expect(cardTitle.tabIndex).toBe(-1);
      expect(screen.getByRole('columnheader', { name: '实付' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '列设置' }));
      expect((screen.getByRole('checkbox', { name: '显示：订单号' }) as HTMLInputElement).disabled).toBe(true);
      fireEvent.click(screen.getByRole('checkbox', { name: '显示：实付' }));
      expect(screen.queryByRole('columnheader', { name: '实付' })).toBeNull();
      expect(localStorage.getItem(storageKey)).toContain('"money"');

      fireEvent.mouseDown(screen.getByRole('link', { name: '钱包概览' }));
      fireEvent.click(screen.getByRole('link', { name: '钱包概览' }));
      expect(document.getElementById('wallet-orders')).toBeNull();
      fireEvent.click(screen.getByRole('link', { name: '账单中心' }));
      expect(await screen.findByText('TOPUP-PREFERENCES')).toBeTruthy();
      expect(screen.queryByRole('columnheader', { name: '实付' })).toBeNull();
      expect(apiMock.myOrders).toHaveBeenCalledTimes(1);
      expect(apiMock.topup).not.toHaveBeenCalled();
    } finally {
      localStorage.removeItem(storageKey);
    }
  });

  it('keeps the ledger preview at five and uses existing cursors only after viewing all', async () => {
    primeAllSuccess();
    const entries = Array.from({ length: 28 }, (_, i) => ({
      id: String(i + 1), kind: 'topup', created_at: 1780000000 - i,
      delta_quota: '1', balance_after_quota: String(1000 - i), reference: `LEDGER-${i + 1}`,
    }));
    const wallet = { available_quota: '1000', reserved_quota: '0', book_balance_quota: '1000', reconciliation: 'matched' };
    apiMock.walletLedger.mockImplementation(({ limit, cursor }: { limit?: number; cursor?: string }) => {
      const start = cursor ? 25 : 0;
      const end = start + (limit ?? 25);
      return ok({ ...wallet, entries: entries.slice(start, end), next_cursor: end < entries.length ? 'older' : null });
    });
    render(<MemoryRouter><Wallet /></MemoryRouter>);

    expect(await screen.findByText('LEDGER-5')).toBeTruthy();
    expect(screen.queryByText('LEDGER-6')).toBeNull();
    expect(screen.queryByRole('button', { name: '查看更早记录' })).toBeNull();
    expect(apiMock.walletLedger).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 5, cursor: undefined }));
    fireEvent.click(screen.getByRole('button', { name: '查看全部流水' }));
    expect(await screen.findByText('LEDGER-25')).toBeTruthy();
    expect(apiMock.walletLedger).toHaveBeenLastCalledWith(expect.objectContaining({ limit: undefined, cursor: undefined }));
    fireEvent.click(screen.getByRole('button', { name: '查看更早记录' }));
    expect(await screen.findByText('LEDGER-28')).toBeTruthy();
    expect(apiMock.walletLedger).toHaveBeenLastCalledWith(expect.objectContaining({ limit: undefined, cursor: 'older' }));
    fireEvent.click(screen.getByRole('button', { name: '收起流水' }));
    expect(await screen.findByText('LEDGER-5')).toBeTruthy();
    expect(screen.queryByText('LEDGER-6')).toBeNull();
    expect(apiMock.walletLedger).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 5, cursor: undefined }));
  });
});

describe('Wallet workspace navigation and plan terms', () => {
  it('opens one section at a time, preserves unrelated parameters and retains the top-up draft after Back', async () => {
    primeAllSuccess();
    render(<MemoryRouter initialEntries={['/wallet?source=dashboard']}>
      <Wallet /><LocationProbe />
    </MemoryRouter>);

    const nav = within(screen.getByRole('navigation', { name: '个人钱包' }));
    expect(nav.getByRole('link', { name: '钱包概览' }).getAttribute('aria-current')).toBe('page');
    await screen.findByText('暂无已记录的额度变动');
    expect(screen.queryByLabelText('充值金额（元）')).toBeNull();
    expect(screen.queryByText('邀请计划')).toBeNull();
    expect(apiMock.topupAmount).not.toHaveBeenCalled();

    fireEvent.click(nav.getByRole('link', { name: '充值中心' }));
    const amount = await screen.findByRole<HTMLInputElement>('spinbutton', { name: '充值金额（元）' });
    fireEvent.change(amount, { target: { value: '27' } });
    expect(screen.getByLabelText('当前地址').textContent).toBe('/wallet?source=dashboard&tab=topup');
    expect(nav.getByRole('link', { name: '充值中心' }).getAttribute('aria-current')).toBe('page');

    fireEvent.click(nav.getByRole('link', { name: '邀请奖励' }));
    await screen.findByText('邀请计划');
    expect(screen.queryByLabelText('充值金额（元）')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '浏览器后退' }));
    expect((await screen.findByRole<HTMLInputElement>('spinbutton', { name: '充值金额（元）' })).value).toBe('27');
    expect(apiMock.getMe).toHaveBeenCalledTimes(1);
    expect(apiMock.topup).not.toHaveBeenCalled();
  });

  it.each([
    ['/wallet#wallet-topup', '充值中心'],
    ['/wallet#wallet-orders', '账单中心'],
    ['/wallet?pay=pending&from=checkout', '账单中心'],
    ['/wallet?tab=unknown', '钱包概览'],
  ])('honors supported legacy anchors and payment deep links: %s', async (url, label) => {
    primeAllSuccess();
    render(<MemoryRouter initialEntries={[url]}><Wallet /><LocationProbe /></MemoryRouter>);
    const nav = within(screen.getByRole('navigation', { name: '个人钱包' }));
    expect(nav.getByRole('link', { name: label }).getAttribute('aria-current')).toBe('page');
    if (url.includes('pay=')) {
      await screen.findByText('已返回钱包。请先核对订单状态，不要重复支付。');
      expect(screen.getByLabelText('当前地址').textContent).toBe('/wallet?from=checkout&tab=bills');
      expect(apiMock.topup).not.toHaveBeenCalled();
    } else {
      await screen.findByText('当前账户');
    }
  });

  it.each([true, false, undefined])('only advertises the same-plan rule when explicitly enabled (%s)', async (flag) => {
    primeAllSuccess();
    apiMock.subscriptionPlans.mockReturnValue(ok([
      { id: 'monthly', name: '月度方案', price: 10, block_same_plan_overlap: flag },
    ]));
    render(<MemoryRouter initialEntries={['/wallet?tab=subscriptions']}><Wallet /></MemoryRouter>);
    const buy = await screen.findByRole<HTMLButtonElement>('button', { name: '余额购买' });
    await waitFor(() => expect(buy.disabled).toBe(false));
    const rule = /同一个套餐须等额度实际用完或到期才可续购/;
    expect(Boolean(screen.queryByText(rule))).toBe(flag === true);
    fireEvent.click(buy);
    const dialog = await screen.findByRole('dialog', { name: '确认购买订阅' });
    expect(rule.test(dialog.textContent ?? '')).toBe(flag === true);
    expect(apiMock.subscriptionBalancePay).not.toHaveBeenCalled();
  });

  it.each([
    [true, '本套餐允许在配额不足时使用钱包额度，实际扣费仍取决于账户与订阅规则。'],
    [false, '本套餐不允许用钱包额度补足套餐用量。'],
    [undefined, '未能确认套餐用完后是否会扣钱包，请先联系客服。'],
  ])('shows the declared wallet fallback on the plan and repeats it before consent (%s)', async (overflow, notice) => {
    primeAllSuccess();
    apiMock.subscriptionPlans.mockReturnValue(ok([
      { id: 'policy-plan', name: '政策测试套餐', price: 10, allow_wallet_overflow: overflow },
    ]));
    render(<MemoryRouter initialEntries={['/wallet?tab=subscriptions']}><Wallet /></MemoryRouter>);
    expect(await screen.findByText(notice)).toBeTruthy();
    const buy = screen.getByRole<HTMLButtonElement>('button', { name: '余额购买' });
    await waitFor(() => expect(buy.disabled).toBe(false));
    fireEvent.click(buy);
    const dialog = await screen.findByRole('dialog', { name: '确认购买订阅' });
    expect(dialog.textContent).toContain(notice);
    expect(dialog.textContent).toContain('每次购买单独计时，不会延长已有套餐的到期时间。');
    expect(dialog.textContent).toContain('已有额度包保留至原到期时间，不合并、不清空、不延长。');
    expect(dialog.textContent).toContain('购买不会自动续费。如需续费，请在「自动续费」中主动确认；自动续费仅从钱包扣款，不会自动充值。');
    expect(dialog.textContent).not.toContain('用量计费倍率');
    expect(apiMock.subscriptionBalancePay).not.toHaveBeenCalled();
  });

  it('shows usage pack multiplier and independent 30-day terms only when the server declares them', async () => {
    const now = Math.floor(Date.now() / 1000);
    primeAllSuccess();
    apiMock.subscriptionPlans.mockReturnValue(ok([
      {
        id: 'plus-id', name: 'Plus 用量包', price: 30, duration_unit: 'day', duration_value: 30,
        total_amount: 6000, quota_reset_period: 'never', allow_balance_pay: true,
        allow_wallet_overflow: false, usage_pack_ratio: 0.85, block_same_plan_overlap: false,
      },
      {
        id: 'legacy-id', name: '旧月度方案', price: 10, duration_unit: 'month', duration_value: 1,
        allow_balance_pay: true, allow_wallet_overflow: true,
      },
    ]));
    apiMock.subscriptionSelf.mockReturnValue(ok([
      {
        id: 'old-plus', plan_id: 'plus-id', plan_name: 'Plus', status: 'active', billing_mode: 'token',
        start_time: now - 60, end_time: now + 86400, amount_total: 6000, amount_used: 500,
        amount_reserved: 50, next_reset_time: 0,
      },
    ]));
    render(<MemoryRouter initialEntries={['/wallet?tab=subscriptions']}><Wallet /></MemoryRouter>);
    await screen.findByText('Plus 用量包');
    expect(screen.getByText('×0.85')).toBeTruthy();
    expect(screen.getAllByText('本套餐每次购买为独立额度包，自购买生效起 30 天有效。')).toHaveLength(1);
    expect(screen.getAllByText('已有额度包保留至原到期时间，不合并、不清空、不延长。')).toHaveLength(2);
    const [buyPlus, buyLegacy] = screen.getAllByRole<HTMLButtonElement>('button', { name: '余额购买' });
    await waitFor(() => expect(buyPlus.disabled).toBe(false));
    fireEvent.click(buyPlus);
    const dialog = await screen.findByRole('dialog', { name: '确认购买订阅' });
    expect(dialog.textContent).toContain('本次有效期：30 天');
    expect(dialog.textContent).toContain('用量计费倍率：×0.85');
    expect(dialog.textContent).toContain('本套餐每次购买为独立额度包，自购买生效起 30 天有效。');
    expect(dialog.textContent).toContain('已有额度包保留至原到期时间，不合并、不清空、不延长。');
    expect(dialog.textContent).toContain('现有额度包：Plus · 剩余 5,500 额度，到期');
    expect(dialog.textContent).toContain('购买不会自动续费。如需续费，请在「自动续费」中主动确认；自动续费仅从钱包扣款，不会自动充值。');
    expect(dialog.textContent).toContain('本套餐不允许用钱包额度补足套餐用量。');
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '确认购买订阅' })).toBeNull());
    await waitFor(() => expect(buyLegacy.disabled).toBe(false));
    fireEvent.click(buyLegacy);
    const legacyDialog = await screen.findByRole('dialog', { name: '确认购买订阅' });
    expect(legacyDialog.textContent).not.toContain('用量计费倍率');
    expect(legacyDialog.textContent).not.toContain('独立额度包');
    expect(apiMock.subscriptionBalancePay).not.toHaveBeenCalled();
  });
});

it('uses a customer-facing payment error without surfacing gateway details or retrying', async () => {
  primeAllSuccess();
  apiMock.topup.mockRejectedValueOnce(new Error('internal_epay_transport_failure'));
  render(<MemoryRouter initialEntries={['/wallet?tab=topup']}><Wallet /></MemoryRouter>);
  await screen.findByText('2,000 额度');
  fireEvent.click(screen.getByRole('button', { name: '前往支付' }));
  expect(await screen.findByText(/暂时无法打开支付页面/)).toBeTruthy();
  expect(screen.queryByText(/internal_epay_transport_failure/)).toBeNull();
  expect(apiMock.topup).toHaveBeenCalledTimes(1);
});

it('does not portray an uncertain referral transfer as no reward', async () => {
  primeAllSuccess();
  apiMock.getMe.mockReturnValue(ok({ id: 'wallet-user', remaining: 1000, aff_quota: 45 }));
  apiMock.affTransfer.mockResolvedValueOnce({ success: false });
  render(<MemoryRouter initialEntries={['/wallet?tab=referrals']}><Wallet /></MemoryRouter>);
  const claim = await screen.findByRole('button', { name: '领取奖励' });
  fireEvent.click(claim);
  await waitFor(() => expect(toastAdd).toHaveBeenCalledWith(expect.stringContaining('暂时无法确认是否领取成功'), 'error'));
  expect(toastAdd).not.toHaveBeenCalledWith('暂无可领取的邀请奖励');
});

it('shows the actual credited quota for a verified voucher redemption', async () => {
  primeAllSuccess();
  apiMock.redeem.mockReturnValueOnce(ok({ quota: 345, replayed: false }));
  render(<MemoryRouter initialEntries={['/wallet?tab=topup']}><Wallet /></MemoryRouter>);
  const code = await screen.findByLabelText('兑换码');
  fireEvent.change(code, { target: { value: 'fixture-voucher' } });
  fireEvent.click(screen.getByRole('button', { name: '立即兑换' }));
  const dialog = await screen.findByRole('dialog', { name: '确认兑换' });
  fireEvent.click(within(dialog).getByRole('button', { name: '确认兑换' }));
  await waitFor(() => expect(toastAdd).toHaveBeenCalledWith('兑换成功，已到账 345 额度。'));
  expect(apiMock.redeem).toHaveBeenCalledOnce();
});

describe('Wallet asset overview', () => {
  const now = 1_800_000_000;
  const pack = (id: string, name: string, end: number, total: number, used: number, extra: Record<string, unknown> = {}) => ({
    id, plan_id: id, plan_name: name, status: 'active', billing_mode: 'token',
    start_time: now - 10, end_time: end, amount_total: total, amount_used: used,
    amount_reserved: 0, next_reset_time: 0, ...extra,
  });

  it('unifies wallet balance, active packs, nearest expiry and charging rules', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now * 1000);
    primeAllSuccess();
    apiMock.getMe.mockReturnValue(ok({ id: 'wallet-user', email: 'u@example.com', remaining: 750, used_quota: 100 }));
    apiMock.subscriptionSelf.mockReturnValue(ok([
      pack('plus', 'Plus', now + 600, 6000, 500),
      pack('legacy', '旧按次月卡', now + 120, 1000, 100, { billing_mode: 'count' }),
      pack('expired', '过期包', now - 1, 5000, 0),
      pack('foreign', '其他用户额度包', now + 60, 9000, 0, { user_id: 'other' }),
    ]));
    render(<MemoryRouter initialEntries={['/wallet']}><Wallet /></MemoryRouter>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    const overview = screen.getByRole('heading', { name: '资产概览' }).closest('.card') as HTMLElement;
    expect(within(overview).getAllByText('钱包可用额度')).toHaveLength(1);
    expect(within(overview).getByText('750 额度')).toBeTruthy();
    expect(within(overview).getByText('生效额度包').nextElementSibling?.textContent).toBe('2 个');
    expect(within(overview).getByText('套餐剩余额度').nextElementSibling?.textContent).toBe('6,400 额度');
    expect(within(overview).getByText('最近到期').nextElementSibling?.textContent)
      .toBe(new Date((now + 120) * 1000).toLocaleString('zh-CN'));
    expect(within(overview).getByText('扣费规则')).toBeTruthy();
    expect(within(overview).getByText(/优先从生效中的套餐额度包扣减/)).toBeTruthy();
    expect(within(overview).queryByText('其他用户额度包')).toBeNull();
    expect(apiMock.subscriptionBalancePay).not.toHaveBeenCalled();
  });

  it('marks unlimited packs and never fabricates a total for invalid pack data', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now * 1000);
    primeAllSuccess();
    apiMock.getMe.mockReturnValue(ok({ id: 'wallet-user', remaining: 750 }));
    apiMock.subscriptionSelf.mockReturnValue(ok([
      pack('unlimited', '不限套餐', now + 300, 0, 500),
    ]));
    const first = render(<MemoryRouter initialEntries={['/wallet']}><Wallet /></MemoryRouter>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    let overview = screen.getByRole('heading', { name: '资产概览' }).closest('.card') as HTMLElement;
    expect(within(overview).getByText('生效额度包').nextElementSibling?.textContent).toBe('1 个');
    expect(within(overview).getByText('套餐剩余额度').nextElementSibling?.textContent).toBe('不限');
    first.unmount();

    apiMock.subscriptionSelf.mockReturnValue(ok([
      pack('broken', '异常包', now + 300, 6000, 500, { amount_used: 'x' }),
    ]));
    render(<MemoryRouter initialEntries={['/wallet']}><Wallet /></MemoryRouter>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    overview = screen.getByRole('heading', { name: '资产概览' }).closest('.card') as HTMLElement;
    expect(within(overview).getByText('套餐剩余额度').nextElementSibling?.textContent).toBe('—');
  });
});
