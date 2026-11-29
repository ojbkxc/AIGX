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
