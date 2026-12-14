/**
 * Wallet 主路径失败态回归（审计 C 组 P1）。
 *
 * 缺陷形态：旧 `load()` 对 7 个请求全部 `.catch(()=>null)`，网络/后端故障被静默
 * 吞成 null，页面误报「管理员尚未配置易支付」，用户无从判断真因。
 *
 * 本测试钉住三件事（正控 + 反控）：
 *   ① 关键请求（getMe / getEpayInfo）rejected → 错误态 + 重试按钮，
 *      **绝不**显示「未配置易支付」；
 *   ② 关键请求成功但 epay=null → 才显示「未配置易支付」（正控，证明不是一刀切报错）；
 *   ③ 订单请求失败 → 订单卡错误态，不与「暂无订单」空态同现。
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, cleanup, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import { i18nReady } from '../i18n';

const apiMock = vi.hoisted(() => ({
  getMe: vi.fn(),
  getEpayInfo: vi.fn(),
  myOrders: vi.fn(),
  getAffCode: vi.fn(),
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

import Wallet from './Wallet';

const ok = <T,>(data: T) => Promise.resolve({ success: true, data });

function primeAllSuccess(): void {
  apiMock.getMe.mockReturnValue(ok({ email: 'u@example.com', quota: 1000 }));
  apiMock.getEpayInfo.mockReturnValue(ok({ enabled: true, price: 200, pay_methods: ['wxpay'] }));
  apiMock.myOrders.mockReturnValue(ok([]));
  apiMock.topupAmount.mockImplementation((amount) => ok({ amount, pay_money: amount, quota: amount * 200 }));
  apiMock.walletLedger.mockReturnValue(ok({ entries: [], next_cursor: null, available_quota: "1000", reserved_quota: "0", book_balance_quota: "1000", coverage: "recorded_only", reconciliation: "matched" }));
  apiMock.getAffCode.mockReturnValue(ok('AFF123'));
  apiMock.checkinStatus.mockReturnValue(Promise.resolve({ success: false }));
  apiMock.subscriptionPlans.mockReturnValue(ok([]));
  apiMock.subscriptionSelf.mockReturnValue(ok([]));
}

beforeEach(async () => {
  // 等应用 i18n 初始化完成再切语言：`../i18n` 的 init 是异步的，
  // 若在 init 之前 changeLanguage，init 结束时会把语言改回自动检测值
  // （jsdom 下为 en），断言中文文案就会随机失败。
  await i18nReady;
  localStorage.setItem('i18n_lang', 'zh');
  await i18n.changeLanguage('zh');
  toastAdd.mockReset();
  Object.values(apiMock).forEach((fn) => fn.mockReset());
});

afterEach(() => cleanup());

describe('Wallet 失败态（C 组 P1）', () => {
  it('getMe 失败 → 错误态 + 重试，且不误报「未配置易支付」（反控）', async () => {
    primeAllSuccess();
    apiMock.getMe.mockReturnValue(Promise.reject(new Error('网络连接失败')));
    render(<MemoryRouter><Wallet /></MemoryRouter>);

    // load 依赖 t，i18n 资源异步就绪后 t 变化会触发一次重载（短暂回骨架屏）；
    // 用 waitFor 等最终错误态，而不是抓到中间态就断言。
    await waitFor(() => expect(screen.getByText(/钱包数据加载失败/)).toBeTruthy());
    expect(screen.getByText('重试')).toBeTruthy();
    // 关键：不能把失败误报成「未配置易支付」
    expect(screen.queryByText(/管理员尚未配置易支付/)).toBeNull();
  });

  it('getEpayInfo 失败 → 错误态，且不显示「未配置易支付」', async () => {
    primeAllSuccess();
    apiMock.getEpayInfo.mockReturnValue(Promise.reject(new Error('500')));
    render(<MemoryRouter><Wallet /></MemoryRouter>);

    await waitFor(() => expect(screen.getByText(/钱包数据加载失败/)).toBeTruthy());
    expect(screen.queryByText(/管理员尚未配置易支付/)).toBeNull();
  });

  it('关键请求成功但 epay=null → 才显示「未配置易支付」（正控）', async () => {
    primeAllSuccess();
    apiMock.getEpayInfo.mockReturnValue(ok(null));
    render(<MemoryRouter><Wallet /></MemoryRouter>);

    await waitFor(() => expect(screen.getByText(/管理员尚未配置易支付/)).toBeTruthy());
    // 正常未启用场景不应出现重试错误态
    expect(screen.queryByText(/钱包数据加载失败/)).toBeNull();
  });

  it('订单失败 → 订单卡错误态，不与「暂无订单」同现', async () => {
    primeAllSuccess();
    apiMock.myOrders.mockReturnValue(Promise.reject(new Error('orders down')));
    render(<MemoryRouter><Wallet /></MemoryRouter>);

    await waitFor(() => expect(screen.getByText(/订单加载失败/)).toBeTruthy());
    expect(screen.queryByText('暂无订单')).toBeNull();
  });

  it('可选请求失败 → 单卡降级 + error Toast，不整页失败', async () => {
    primeAllSuccess();
    apiMock.checkinStatus.mockReturnValue(Promise.reject(new Error('checkin down')));
    render(<MemoryRouter><Wallet /></MemoryRouter>);

    // 支付卡照常渲染（未落入错误态）
    await waitFor(() => expect(screen.getByText('充值')).toBeTruthy());
    expect(screen.queryByText(/钱包数据加载失败/)).toBeNull();
    // 可选请求失败触发 error 级 toast
    await waitFor(() =>
      expect(toastAdd).toHaveBeenCalledWith('部分数据加载失败，请刷新重试', 'error'),
    );
  });
});

describe('Wallet payment return', () => {
  it('treats the return as a hint and refreshes owned balance/orders without starting another payment', async () => {
    primeAllSuccess();
    const previousUrl = window.location.href;
    const previousState = window.history.state;
    window.history.replaceState({ walletTest: true }, '', '/wallet?pay=success&source=test#wallet-orders');
    try {
      render(<MemoryRouter><Wallet /></MemoryRouter>);
      await screen.findByText('已返回钱包。请先核对订单状态，不要重复支付。');
      expect(window.location.href).toContain('/wallet?source=test#wallet-orders');
      expect(window.history.state).toEqual({ walletTest: true });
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
    } finally {
      window.history.replaceState(previousState, '', previousUrl);
    }
  });
});


it('显示服务端精确试算，报价失效后不继续支付', async () => {
  primeAllSuccess();
  apiMock.topupAmount.mockResolvedValueOnce({ success: true, data: { amount: 10, pay_money: 7.51, quota: 2199 } });
  apiMock.topupAmount.mockResolvedValueOnce({ success: true, data: { amount: 10, pay_money: 8, quota: 2222 } });
  apiMock.topup.mockRejectedValueOnce(Object.assign(new Error('quote changed'), { status: 409 }));
  render(<MemoryRouter><Wallet /></MemoryRouter>);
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
  const { unmount } = render(<MemoryRouter><Wallet /></MemoryRouter>);
  await screen.findByText('380 额度');
  const amountInput = screen.getByRole('spinbutton', { name: '充值金额（元）' });
  fireEvent.change(amountInput, { target: { value: '10.5' } });
  expect((screen.getByRole('button', { name: '前往支付' }) as HTMLButtonElement).disabled).toBe(true);
  expect(apiMock.topup).not.toHaveBeenCalled();
  unmount();
  apiMock.getEpayInfo.mockReturnValue(ok(null));
  render(<MemoryRouter><Wallet /></MemoryRouter>);
  await screen.findByText('380 额度');
  expect(screen.getByText(/管理员尚未配置易支付/)).toBeTruthy();
});
