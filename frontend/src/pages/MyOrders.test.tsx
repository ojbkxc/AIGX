/**
 * 「我的订单」订单入口的角色口径（订单管理改造）。
 *
 * 钉住两件事：
 *   ① 管理员访问 /my-orders → 重定向 /orders-admin（不再渲染用户自助视图，
 *      也不该发用户侧请求）；
 *   ② 普通用户访问 /my-orders → 正常渲染「我的订单」（正控：重定向没有误伤）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { i18nReady } from '../i18n';
import i18n from 'i18next';

const apiMock = vi.hoisted(() => ({
  myOrders: vi.fn(),
  mySubscriptionOrders: vi.fn(),
  subscriptionSelf: vi.fn(),
}));

vi.mock('../api', () => ({ api: apiMock }));

import MyOrders from './MyOrders';

const ok = <T,>(data: T) => Promise.resolve({ success: true, data });

function TicketDestination() {
  const location = useLocation();
  return <div>{location.pathname}{location.search} · {location.state?.orderSupport ?? 'no reference'}</div>;
}

function renderAt(path: string): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/my-orders" element={<MyOrders />} />
        <Route path="/orders-admin" element={<div>ADMIN_ORDERS_PAGE</div>} />
        <Route path="/tickets" element={<TicketDestination />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(async () => {
  await i18nReady;
  localStorage.setItem('i18n_lang', 'zh');
  await i18n.changeLanguage('zh');
  Object.values(apiMock).forEach((fn) => fn.mockReset());
  apiMock.myOrders.mockReturnValue(ok([]));
  apiMock.mySubscriptionOrders.mockReturnValue(ok([]));
  apiMock.subscriptionSelf.mockReturnValue(ok([]));
});

afterEach(() => {
  cleanup();
  localStorage.removeItem('role');
});

describe('我的订单：角色口径', () => {
  it('管理员访问 /my-orders 被重定向到 /orders-admin，且不发用户侧请求', async () => {
    localStorage.setItem('role', 'admin');
    renderAt('/my-orders');

    await waitFor(() => expect(screen.getByText('ADMIN_ORDERS_PAGE')).toBeTruthy());
    expect(apiMock.myOrders).not.toHaveBeenCalled();
    expect(screen.queryByText('暂无充值订单')).toBeNull();
  });

  it('普通用户留在「我的订单」（正控，行为不变）', async () => {
    localStorage.setItem('role', 'user');
    renderAt('/my-orders');

    await waitFor(() => expect(apiMock.myOrders).toHaveBeenCalled());
    expect(screen.queryByText('ADMIN_ORDERS_PAGE')).toBeNull();
    // 页面标题仍是「我的订单」
    expect(screen.getByRole('heading', { name: '我的订单' })).toBeTruthy();
    await waitFor(() => expect(screen.getByText('暂无充值订单')).toBeTruthy());
  });
});

describe('我的订单：工单入口', () => {
  it('没有订单也能从页首打开工单列表', async () => {
    localStorage.setItem('role', 'user');
    renderAt('/my-orders');
    fireEvent.click(screen.getByRole('link', { name: '我的工单' }));
    expect(await screen.findByText('/tickets · no reference')).toBeTruthy();
  });

  it.each([
    ['充值订单', 'MANUAL-1234'],
    ['订阅订单', 'SUB-sample-NO1234'],
  ])('从%s只带所选订单号打开草稿，不写入 URL', async (tab, number) => {
    localStorage.setItem('role', 'user');
    apiMock.myOrders.mockReturnValue(ok([{ trade_no: 'MANUAL-1234' }, { trade_no: 'MANUAL-5678' }]));
    apiMock.mySubscriptionOrders.mockReturnValue(ok([{ order_no: 'SUB-sample-NO1234' }]));
    renderAt('/my-orders');
    fireEvent.click(screen.getByRole('tab', { name: tab }));
    const row = (await screen.findByRole('button', { name: number })).closest('tr')!;
    const help = within(row).getByRole('link', { name: '订单求助' });
    expect(help.getAttribute('href')).toBe('/tickets');
    fireEvent.click(help);
    expect(await screen.findByText(`/tickets · ${number}`)).toBeTruthy();
  });
});

it('keeps amounts and the order number without leaking unknown backend status or payment codes', async () => {
  localStorage.setItem('role', 'user');
  apiMock.myOrders.mockReturnValue(ok([{
    trade_no: 'FIXTURE-ORDER', status: 'internal_order_pending_callback', payment_method: 'provider_mode_internal',
    amount: 20, money: 17.49, quota: 3498,
  }]));
  renderAt('/my-orders');
  fireEvent.click(await screen.findByRole('button', { name: 'FIXTURE-ORDER' }));
  const modal = await screen.findByRole('dialog', { name: '充值订单详情' });
  expect(within(modal).getByText('¥17.49')).toBeTruthy();
  expect(within(modal).getByText('3,498')).toBeTruthy();
  expect(within(modal).getByText('状态未知')).toBeTruthy();
  expect(within(modal).getByText('支付方式未知')).toBeTruthy();
  expect(screen.queryByText('internal_order_pending_callback')).toBeNull();
  expect(screen.queryByText('provider_mode_internal')).toBeNull();
});

describe('我的订单：移动端卡片字段', () => {
  it('keeps mobile card column labels and action cells on order rows', async () => {
    localStorage.setItem('role', 'user');
    apiMock.myOrders.mockReturnValue(ok([{ trade_no: 'MOBILE-ORDER-1', amount: 10, money: 9, status: 'paid' }]));
    renderAt('/my-orders');
    const row = (await screen.findByRole('button', { name: 'MOBILE-ORDER-1' })).closest('tr')!;
    expect(row.querySelector('td[data-col="订单号"]')?.className).toContain('ord-cell-no');
    expect(row.querySelector('td[data-col="实付"]')?.textContent).toBe('¥9.00');
    expect(row.querySelector('td[data-col="状态"]')?.className).toContain('ord-cell-status');
    expect(row.querySelector('td[data-col="操作"]')?.className).toContain('ord-cell-actions');
    expect(within(row).getByRole('link', { name: '订单求助' }).getAttribute('href')).toBe('/tickets');
  });
});
