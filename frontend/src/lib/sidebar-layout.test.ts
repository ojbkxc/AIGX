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
    // 正控：/maintenance 现在是真实一级菜单（#8），同样可被隐藏（不在 LEGACY 里）
    expect(LEGACY_MENU_KEYS).not.toContain('/maintenance');
    expect(normalizeHidden({ hidden: ['/maintenance'] }).hidden).toEqual(['/maintenance']);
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

describe('侧栏分组：照 A2A v3.7.4（概览 / 分发与商业化 / 转发链路 / 诊断 / 系统）', () => {
  it('路由显示 A2A 名称「路由」，且只对管理员可见', () => {
    expect(roleFilter(SIDEBAR_MENUS, true).find((m) => m.key === '/routing')?.labelKey).toBe('路由');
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

  it('五组分打字面量（概览 / 分发与商业化 / 转发链路 / 诊断 / 系统）', () => {
    expect(SIDEBAR_GROUPS.map((g) => g.id)).toEqual(['overview', 'distribution', 'forward', 'diagnostics', 'system']);
    expect(SIDEBAR_GROUPS.map((g) => g.labelKey)).toEqual(['概览', '分发与商业化', '转发链路', '诊断', '系统']);
  });

  it('A2A 核心菜单落在对应分组：账号/签到中心→概览、路由/模型/Agent/MCP→转发链路、定时/自动维护→诊断、插件/设置→系统', () => {
    const byKey = new Map(SIDEBAR_MENUS.map((m) => [m.key, m]));
    expect(byKey.get('/channels')?.labelKey).toBe('账号');
    expect(byKey.get('/channels')?.group).toBe('overview');
    expect(byKey.get('/channels/checkins')?.labelKey).toBe('签到中心');
    expect(byKey.get('/channels/checkins')?.group).toBe('overview');
    expect(byKey.get('/routing')?.group).toBe('forward');
    expect(byKey.get('/model-manage')?.group).toBe('forward');
    expect(byKey.get('/agent')?.labelKey).toBe('Agent 配置');
    expect(byKey.get('/agent')?.group).toBe('forward');
    expect(byKey.get('/tools')?.labelKey).toBe('MCP & Skills');
    expect(byKey.get('/tools')?.group).toBe('forward');
    expect(byKey.get('/scheduled-tasks')?.labelKey).toBe('定时任务');
    expect(byKey.get('/scheduled-tasks')?.group).toBe('diagnostics');
    expect(byKey.get('/maintenance')?.labelKey).toBe('自动维护');
    expect(byKey.get('/maintenance')?.group).toBe('diagnostics');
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

// 插件入口：用户反馈旧「插件工作区」rail 壳交互割裂，改为 A2A 单入口「插件」(/plugins)；
// 兼容矩阵保留为独立诊断入口。
describe('侧栏插件入口：A2A 单入口「插件」+ 兼容矩阵', () => {
  const pluginMenus = SIDEBAR_MENUS.filter(m => m.key.startsWith('/plugin'));

  it('侧栏插件菜单项为 /plugins（插件）与 /plugin-compatibility（兼容矩阵），均仅管理员可见并归入系统组', () => {
    expect(pluginMenus.map(m => m.key)).toEqual(['/plugins', '/plugin-compatibility']);
    expect(pluginMenus.map(m => m.labelKey)).toEqual(['插件', '兼容矩阵']);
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
  });
});
