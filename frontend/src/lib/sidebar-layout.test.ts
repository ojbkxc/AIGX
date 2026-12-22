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

  it('已删旧页面的历史 key（/plugin-workspace 等）被剔除', () => {
    // 老存盘里可能躺着插件管理 / 旧工作区壳 / 账号池 / 签到 / 独立诊断页的 key
    const layout = normalizeHidden({
      hidden: ['/plugin-workspace', '/chat', '/accounts', '/account-sessions', '/checkin', '/diagnostics', '/keys'],
    });
    expect(layout.hidden).toEqual(['/chat', '/keys']);
    expect(LEGACY_MENU_KEYS).toContain('/plugin-workspace');
    expect(SIDEBAR_MENUS.some(({ key }) => key === '/plugin-workspace')).toBe(false);
    // 正控：合法 key 一个不少（每个历史 key 单独规整都落空）
    for (const legacy of LEGACY_MENU_KEYS) expect(normalizeHidden({ hidden: [legacy] }).hidden).toEqual([]);
    // 正控：/plugins 现在是真实一级菜单，不应再被当作历史 key 剔除
    expect(LEGACY_MENU_KEYS).not.toContain('/plugins');
    expect(SIDEBAR_MENUS.some(({ key }) => key === '/plugins')).toBe(true);
  });

  it('已归入插件页 / 运维工作区子导航的六个外层菜单入口被当作历史 key 剔除，/channels 保留', () => {
    const embedded = ['/channels/checkins', '/routing', '/scheduled-tasks', '/maintenance', '/tools', '/plugin-compatibility'];
    for (const key of embedded) {
      expect(LEGACY_MENU_KEYS).toContain(key);
      expect(SIDEBAR_MENUS.some((m) => m.key === key)).toBe(false);
      expect(normalizeHidden({ hidden: [key] }).hidden).toEqual([]);
    }
    expect(LEGACY_MENU_KEYS).not.toContain('/channels');
    const channels = SIDEBAR_MENUS.find((m) => m.key === '/channels');
    expect(channels?.group).toBe('forward');
    expect(channels?.adminOnly).toBe(true);
    // 正控：同级仍在用的菜单不受影响，仍可隐藏
    expect(normalizeHidden({ hidden: ['/channels', '/model-manage', '/agent'] }).hidden).toEqual(['/channels', '/model-manage', '/agent']);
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

describe('侧栏分组：概览 / 分发与商业化 / 转发链路 / 系统（「诊断」组清空后移除）', () => {
  it('账号 / 签到中心 / 路由 / 定时任务 / 自动维护 / MCP & Skills / 兼容矩阵 不再占外层侧栏，供应渠道保留', () => {
    const keys = SIDEBAR_MENUS.map((m) => m.key);
    for (const removed of ['/channels/checkins', '/routing', '/scheduled-tasks', '/maintenance', '/tools', '/plugin-compatibility']) {
      expect(keys).not.toContain(removed);
    }
    // 正控：仍有别的入口/路由在用的菜单保留
    for (const kept of ['/channels', '/model-manage', '/agent', '/plugins', '/settings', '/keys', '/logs']) {
      expect(keys).toContain(kept);
    }
    expect(roleFilter(SIDEBAR_MENUS, true).find((m) => m.key === '/channels')?.group).toBe('forward');
    expect(roleFilter(SIDEBAR_MENUS, false).some((m) => m.key === '/channels')).toBe(false);
    expect(roleFilter(SIDEBAR_MENUS, true).find((m) => m.key === '/model-manage')?.labelKey).toBe('模型管理');
    expect(roleFilter(SIDEBAR_MENUS, false).some((m) => m.key === '/model-manage')).toBe(false);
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

  it('四组分打字面量（概览 / 分发与商业化 / 转发链路 / 系统）', () => {
    expect(SIDEBAR_GROUPS.map((g) => g.id)).toEqual(['overview', 'distribution', 'forward', 'system']);
    expect(SIDEBAR_GROUPS.map((g) => g.labelKey)).toEqual(['概览', '分发与商业化', '转发链路', '系统']);
  });

  it('保留菜单落在对应分组：模型管理/Agent→转发链路、插件/设置→系统、密钥/日志→分发与商业化', () => {
    const byKey = new Map(SIDEBAR_MENUS.map((m) => [m.key, m]));
    expect(byKey.get('/model-manage')?.group).toBe('forward');
    expect(byKey.get('/agent')?.labelKey).toBe('Agent 配置');
    expect(byKey.get('/agent')?.group).toBe('forward');
    expect(byKey.get('/plugins')?.labelKey).toBe('插件');
    expect(byKey.get('/plugins')?.group).toBe('system');
    expect(byKey.get('/keys')?.group).toBe('distribution');
    expect(byKey.get('/logs')?.labelKey).toBe('请求日志');
    expect(byKey.get('/logs')?.group).toBe('distribution');
    expect(byKey.get('/settings')?.labelKey).toBe('设置');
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

// 插件入口：用户反馈旧「插件工作区」rail 壳交互割裂，改为 A2A 单入口「插件」(/plugins)。
// 兼容矩阵已归插件页子导航，不再占侧栏项。
describe('侧栏插件入口：A2A 单入口「插件」', () => {
  const pluginMenus = SIDEBAR_MENUS.filter(m => m.key.startsWith('/plugin'));

  it('侧栏插件菜单项只剩 /plugins（插件），仅管理员可见并归入系统组', () => {
    expect(pluginMenus.map(m => m.key)).toEqual(['/plugins']);
    expect(pluginMenus.map(m => m.labelKey)).toEqual(['插件']);
    for (const menu of pluginMenus) {
      expect(menu.adminOnly).toBe(true);
      expect(menu.group).toBe('system');
    }
  });

  it('旧插件工作区壳与其它插件子页不再是侧栏项', () => {
    const keys = SIDEBAR_MENUS.map(m => m.key);
    expect(keys).not.toContain('/plugin-workspace');
    expect(keys).not.toContain('/plugin-installations');
    expect(keys).not.toContain('/plugin-tasks');
    expect(keys).not.toContain('/plugin-center');
    expect(keys).not.toContain('/plugin-compatibility');
  });
});
