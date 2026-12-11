/**
 * 「我的订单」订单入口的角色口径（订单管理改造）。
 *
 * 钉住两件事：
 *   ① 管理员访问 /my-orders → 重定向 /orders-admin（不再渲染用户自助视图，
 *      也不该发用户侧请求）；
 *   ② 普通用户访问 /my-orders → 正常渲染「我的订单」（正控：重定向没有误伤）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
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

function renderAt(path: string): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/my-orders" element={<MyOrders />} />
        <Route path="/orders-admin" element={<div>ADMIN_ORDERS_PAGE</div>} />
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
