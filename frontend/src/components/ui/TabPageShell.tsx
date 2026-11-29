/**
 * AIGX · TabPageShell —— Tab 页壳原语。
 *
 * 收敛 Products / Gateways / Keys 等页此前各自手写、且高度同构的
 * 「Tab 切换 + URL 同步」模板，封装五件事：
 *
 * 1) URL 同步：`?tab=<key>` 读入激活项；切换写回 URL（replace，不留历史
 *    中间态），切回默认键时删除参数保持 URL 干净；
 * 2) 白名单：URL 值不在 items 清单内 → 回落 defaultKey（防任意参数污染
 *    激活态与面板挂载判定）；
 * 3) 别名：旧入口的 tab 值（如 upstream / gateway → providers）映射到
 *    当前 key，URL 同步改写为规范值（replace），书签与外链不 404；
 * 4) 保活挂载：面板首次访问才挂载，之后隐藏不卸载——切回不重新拉数据、
 *    不丢筛选状态；外部导航（改 URL 不经 onChange）会把当前项补进已挂载
 *    集合，否则面板容器判定为 false → 空白；
 * 5) 面板渲染：items 驱动，每个面板一个 hidden 容器，激活项可见。
 *
 * 标签栏复用既有 Tabs 组件（含 WAI-ARIA roving tabindex / 方向键），
 * 本壳只负责 URL、挂载与显隐的编排。
 *
 * 接入范式（样板见 pages/Products）：
 *   <TabPageShell
 *     defaultKey="plans"
 *     items={[{ key: 'plans', label: t('套餐管理') }, ...]}
 *     panels={{ plans: <Plans embedded />, billing: <BillingSettings /> }}
 *   />
 */
import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { cn } from '../../lib/utils';
import Tabs, { type TabItem } from './Tabs';

export interface TabPageShellProps<K extends string> {
  /** Tab 清单（同时作为白名单：URL 只认这里的 key） */
  items: TabItem<K>[];
  /** 默认 Tab（URL 无参 / 非法值 / 别名缺失时的激活项） */
  defaultKey: K;
  /** 面板内容：key → 面板节点；未访问过的面板不挂载 */
  panels: Record<K, React.ReactNode>;
  /** URL 参数名（默认 'tab'） */
  paramName?: string;
  /** 旧 tab 值 → 当前 key（书签 / 外链兼容，URL 改写为规范值） */
  aliases?: Record<string, K>;
  /** Tab 栏 aria-label */
  ariaLabel?: string;
  /** Tab 栏附加类名（透传 Tabs） */
  tabsClassName?: string;
  /** 壳容器附加类名 */
  className?: string;
}

export default function TabPageShell<K extends string>({
  items,
  defaultKey,
  panels,
  paramName = 'tab',
  aliases,
  ariaLabel,
  tabsClassName,
  className,
}: TabPageShellProps<K>): JSX.Element {
  const [params, setParams] = useSearchParams();

  /**
   * URL 值 → 激活 key：白名单优先，别名兜底，最后回落默认。
   * 别名目标也须在白名单内，防 aliases 配错指向不存在的 Tab。
   */
  const resolveKey = (raw: string | null): K => {
    if (raw != null && items.some((item) => item.key === raw)) return raw as K;
    const aliased = raw != null ? aliases?.[raw] : undefined;
    if (aliased != null && items.some((item) => item.key === aliased)) return aliased;
    return defaultKey;
  };

  const tabParam = params.get(paramName);
  const active = resolveKey(tabParam);

  /**
   * 别名归一：URL 里的旧值改写成规范 key（replace 不留中间态）；
   * 规范值等于默认键时直接删参数，保持 URL 干净。非别名值不动。
   */
  useEffect(() => {
    const raw = params.get(paramName);
    const aliased = raw != null ? aliases?.[raw] : undefined;
    if (aliased == null) return;
    const next = new URLSearchParams(params);
    if (aliased === defaultKey) next.delete(paramName);
    else next.set(paramName, aliased);
    setParams(next, { replace: true });
  }, [params, setParams, aliases, paramName, defaultKey]);

  // 已访问过的 Tab 集合：挂载过就不卸载（切换只切显隐）
  const [mounted, setMounted] = useState<Set<K>>(() => new Set([active]));

  // 外部导航（如行内「管理账号」改 URL 不经 onChange）会改 active 但没走
  // change()，必须把当前项补进已挂载集合，否则面板容器里判定为 false → 空白。
  useEffect(() => {
    setMounted((prev) => (prev.has(active) ? prev : new Set(prev).add(active)));
  }, [active]);

  const change = (next: K): void => {
    if (next === active) return;
    setMounted((prev) => (prev.has(next) ? prev : new Set(prev).add(next)));
    const nextParams = new URLSearchParams(params);
    if (next === defaultKey) nextParams.delete(paramName);
    else nextParams.set(paramName, next);
    setParams(nextParams, { replace: true });
  };

  return (
    <div className={cn('tab-page-shell', className)}>
      <Tabs<K>
        items={items}
        active={active}
        onChange={change}
        className={tabsClassName}
        ariaLabel={ariaLabel}
      />
      {items.map((item) => (
        <div key={item.key} hidden={active !== item.key}>
          {mounted.has(item.key) && panels[item.key]}
        </div>
      ))}
    </div>
  );
}
