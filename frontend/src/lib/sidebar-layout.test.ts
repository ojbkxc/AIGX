// lib/sidebar-layout.ts 平铺形态的判据：hidden 字段怎么规整。
//
// 三条核心断言：
//   1. 未知菜单键被丢弃（降级回旧版本时，存盘里可能躺着已删除的菜单）；
//   2. 固定项（/settings）不可隐藏，normalize 时被剔除；
//   3. 重复 key 去重（脏数据不应该让 hidden 列表膨胀）。
import { describe, expect, it } from 'vitest';
import {
  LEGACY_MENU_KEYS,
  SIDEBAR_GROUPS,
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

  it('已删旧页面的历史 key（/plugins 等）被剔除', () => {
    // 老存盘里可能躺着插件管理 / 账号池 / 签到 / 独立诊断页的 key
    const layout = normalizeHidden({
      hidden: ['/plugins', '/chat', '/accounts', '/account-sessions', '/checkin', '/diagnostics', '/maintenance', '/keys'],
    });
    expect(layout.hidden).toEqual(['/chat', '/keys']);
    expect(LEGACY_MENU_KEYS).toContain('/plugins');
    expect(LEGACY_MENU_KEYS).toContain('/maintenance');
    expect(SIDEBAR_MENUS.some(({ key }) => key === '/maintenance')).toBe(false);
    // 正控：合法 key 一个不少
    for (const legacy of LEGACY_MENU_KEYS) expect(normalizeHidden({ hidden: [legacy] }).hidden).toEqual([]);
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

describe('侧栏分组：四组完整性', () => {
  it('路由网络显示新名称，但保留管理员原有链接', () => {
    expect(roleFilter(SIDEBAR_MENUS, true).find((m) => m.key === '/routing')?.labelKey).toBe('路由网络');
    expect(roleFilter(SIDEBAR_MENUS, false).some((m) => m.key === '/routing')).toBe(false);
  });

  it('每个菜单都属于且只属于一个已注册分组，分组内非空（管理员视角）', () => {
    const groupIds = SIDEBAR_GROUPS.map((g) => g.id);
    for (const menu of SIDEBAR_MENUS) {
      expect(groupIds).toContain(menu.group);
    }
    const adminMenus = roleFilter(SIDEBAR_MENUS, true);
    for (const g of SIDEBAR_GROUPS) {
      expect(adminMenus.some((m) => m.group === g.id)).toBe(true);
    }
  });

  it('四组分打字面量（概览 / 网关与路由 / 分发与商业化 / 交互、调试与系统）', () => {
    expect(SIDEBAR_GROUPS.map((g) => g.id)).toEqual(['overview', 'gateway', 'distribution', 'system']);
    expect(SIDEBAR_GROUPS.map((g) => g.labelKey)).toEqual(['概览', '网关与路由', '分发与商业化', '交互、调试与系统']);
  });

  it('「供应渠道」落在网关与路由组；密钥/日志落在分发与商业化组', () => {
    const byKey = new Map(SIDEBAR_MENUS.map((m) => [m.key, m]));
    expect(byKey.get('/channels')?.labelKey).toBe('供应渠道');
    expect(byKey.get('/channels')?.group).toBe('gateway');
    expect(byKey.get('/model-manage')?.group).toBe('gateway');
    expect(byKey.get('/routing')?.group).toBe('gateway');
    expect(byKey.get('/keys')?.group).toBe('distribution');
    expect(byKey.get('/logs')?.group).toBe('distribution');
    expect(byKey.get('/settings')?.group).toBe('system');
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

  it('个人钱包从管理员导航移出，机构订单和系统设置保留', () => {
    expect(adminKeys()).toContain('/settings');
    expect(adminKeys()).not.toContain('/wallet');
    expect(userKeys()).toContain('/wallet');
    expect(adminKeys()).toContain('/keys');
  });

  it('hideForAdmin 只作用于管理员：普通用户看不到任何 adminOnly 项', () => {
    expect(userKeys()).not.toContain('/settings');
    expect(userKeys()).not.toContain('/users');
  });
});

// 插件入口精简（UI 第二批A）：侧栏只保留统一工作区与兼容矩阵；
// 安装管理 / 定时任务 / 状态总览统一从工作区子导航进入，避免同一功能多处重复。
describe('侧栏插件入口：精简为统一工作区 + 兼容矩阵', () => {
  const pluginMenus = SIDEBAR_MENUS.filter(m => m.key.startsWith('/plugin'));

  it('侧栏只保留两个插件菜单项，且都只对管理员可见并归入网关分组', () => {
    expect(pluginMenus.map(m => m.key)).toEqual(['/plugin-workspace', '/plugin-compatibility']);
    expect(pluginMenus.map(m => m.labelKey)).toEqual(['插件工作区', '兼容矩阵']);
    for (const menu of pluginMenus) {
      expect(menu.adminOnly).toBe(true);
      expect(menu.group).toBe('gateway');
    }
  });

  it('安装管理 / 定时任务 / 状态总览不再是侧栏项（保留真实路由与工作区子导航可达）', () => {
    const keys = SIDEBAR_MENUS.map(m => m.key);
    expect(keys).not.toContain('/plugin-installations');
    expect(keys).not.toContain('/plugin-tasks');
    expect(keys).not.toContain('/plugin-center');
  });
});
