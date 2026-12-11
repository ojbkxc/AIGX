// lib/sidebar-layout.ts 平铺形态的判据：hidden 字段怎么规整。
//
// 三条核心断言：
//   1. 未知菜单键被丢弃（降级回旧版本时，存盘里可能躺着已删除的菜单）；
//   2. 固定项（/settings）不可隐藏，normalize 时被剔除；
//   3. 重复 key 去重（脏数据不应该让 hidden 列表膨胀）。
import { describe, expect, it } from 'vitest';
import {
  SIDEBAR_MENUS,
  defaultLayout,
  isFixedMenu,
  normalizeHidden,
  roleFilter,
  setItemHidden,
} from './sidebar-layout';

describe('平铺布局：hidden 字段规整', () => {
  it('未知菜单键被丢弃', () => {
    const layout = normalizeHidden({
      hidden: ['/chat', '/not-exist', '/keys', '/also-not-exist'],
    });
    expect(layout.hidden).toEqual(['/chat', '/keys']);
  });

  it('固定项（/settings）不可隐藏，normalize 时被剔除', () => {
    const fixed = SIDEBAR_MENUS.find((m) => m.fixed);
    if (!fixed) throw new Error('SIDEBAR_MENUS 里应有至少一个固定项');
    const layout = normalizeHidden({ hidden: [fixed.key, '/chat'] });
    expect(layout.hidden).toEqual(['/chat']);
    expect(isFixedMenu(fixed.key)).toBe(true);
    // setItemHidden 也拒绝隐藏固定项
    expect(setItemHidden(defaultLayout(), fixed.key, true)).toBeNull();
  });

  it('重复 key 去重', () => {
    const layout = normalizeHidden({ hidden: ['/chat', '/keys', '/chat', '/logs', '/keys'] });
    expect(layout.hidden).toEqual(['/chat', '/keys', '/logs']);
  });
});

// 订单入口的角色口径：管理员看「订单管理」（全量），普通用户看「我的订单」。
// 两侧都必须有正控（各自的入口仍在），避免「过滤过头把两边都藏了」。
describe('角色过滤：订单入口', () => {
  const adminKeys = (): string[] => roleFilter(SIDEBAR_MENUS, true).map((m) => m.key);
  const userKeys = (): string[] => roleFilter(SIDEBAR_MENUS, false).map((m) => m.key);

  it('管理员看不到「我的订单」，看得到「订单管理」', () => {
    expect(adminKeys()).not.toContain('/my-orders');
    expect(adminKeys()).toContain('/orders-admin');
  });

  it('普通用户看得到「我的订单」，看不到「订单管理」', () => {
    expect(userKeys()).toContain('/my-orders');
    expect(userKeys()).not.toContain('/orders-admin');
  });

  it('其它菜单不受影响（正控：管理员仍见系统设置/钱包）', () => {
    expect(adminKeys()).toContain('/settings');
    expect(adminKeys()).toContain('/wallet');
    expect(adminKeys()).toContain('/keys');
  });

  it('hideForAdmin 只作用于管理员：普通用户看不到任何 adminOnly 项', () => {
    expect(userKeys()).not.toContain('/settings');
    expect(userKeys()).not.toContain('/users');
  });
});
