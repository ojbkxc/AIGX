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
 * 5) 面板渲染：items 驱动，每个面板一个 hidden 容器，激活项可见；
 * 6) 开关：`syncUrl`（默认 true，切换写 URL；false 仅切激活项不写 URL）与
 *    `keepAlive`（默认 true，面板保活；false 切换即卸载，等价条件渲染）——
 *    默认行为与未引入开关前完全一致，供 ModelManage 等页恢复旧语义复用。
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
import React, { useEffect, useId, useState } from 'react';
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
  /**
   * 切换是否写回 URL（默认 true）。
   * true：change() 写 URL（replace），别名归一 effect 改写 URL，保持现状；
   * false：change() 不写 URL（仅切激活项，不动 searchParams），别名归一
   *       effect 只读 URL 决定激活项、不回写。
   */
  syncUrl?: boolean;
  /**
   * 面板保活挂载（默认 true）。
   * true：面板首次访问后保活，切走只 hidden 不卸载（保持现状）；
   * false：切换即卸载非激活面板（等价条件渲染，不维护 mounted 集合）。
   */
  keepAlive?: boolean;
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
  syncUrl = true,
  keepAlive = true,
}: TabPageShellProps<K>): JSX.Element {
  const [params, setParams] = useSearchParams();
  // WAI-ARIA tab↔tabpanel 关联：Tabs 输出 aria-controls，面板输出 role=tabpanel。
  // useId 去冒号，避免生成非法 CSS 选择器（非必需，但与项目其他组件口径一致）。
  const idPrefix = `tps-${useId().replace(/:/g, '')}`;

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
  const derivedActive = resolveKey(tabParam);

  /**
   * 激活项来源：
   * - syncUrl=true（默认）：直接派生自 URL，行为与引入开关前完全一致；
   * - syncUrl=false：由本地 state 驱动——点击切换只改本地激活项、不写 URL；
   *   初始值仍从 URL 解析（含别名），外部导航改 URL 时跟随（仅读不回写）。
   */
  const [localActive, setLocalActive] = useState<K>(derivedActive);
  useEffect(() => {
    if (syncUrl) return;
    setLocalActive(derivedActive);
  }, [derivedActive, syncUrl]);

  const active = syncUrl ? derivedActive : localActive;

  /**
   * 别名归一：URL 里的旧值改写成规范 key（replace 不留中间态）；
   * 规范值等于默认键时直接删参数，保持 URL 干净。非别名值不动。
   */
  useEffect(() => {
    if (!syncUrl) return;
    const raw = params.get(paramName);
    const aliased = raw != null ? aliases?.[raw] : undefined;
    if (aliased == null) return;
    const next = new URLSearchParams(params);
    if (aliased === defaultKey) next.delete(paramName);
    else next.set(paramName, aliased);
    setParams(next, { replace: true });
  }, [params, setParams, aliases, paramName, defaultKey, syncUrl]);

  // 已访问过的 Tab 集合：挂载过就不卸载（切换只切显隐）
  const [mounted, setMounted] = useState<Set<K>>(() => new Set([active]));

  // 外部导航（如行内「管理账号」改 URL 不经 onChange）会改 active 但没走
  // change()，必须把当前项补进已挂载集合，否则面板容器里判定为 false → 空白。
  // keepAlive=false 时不维护 mounted 集合，无需补挂载。
  useEffect(() => {
    if (!keepAlive) return;
    setMounted((prev) => (prev.has(active) ? prev : new Set(prev).add(active)));
  }, [active, keepAlive]);

  const change = (next: K): void => {
    if (next === active) return;
    if (keepAlive) {
      setMounted((prev) => (prev.has(next) ? prev : new Set(prev).add(next)));
    }
    if (!syncUrl) {
      // 不写 URL：仅切本地激活项（不动 searchParams）。
      setLocalActive(next);
      return;
    }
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
        idPrefix={idPrefix}
      />
      {items.map((item) => {
        const isActive = active === item.key;
        // keepAlive=true：挂载过即渲染（保活）；false：仅渲染当前激活面板。
        const shouldRenderPanel = keepAlive ? mounted.has(item.key) : isActive;
        return (
          <div
            key={item.key}
            id={`${idPrefix}-panel-${item.key}`}
            role="tabpanel"
            aria-labelledby={`${idPrefix}-tab-${item.key}`}
            hidden={!isActive}
          >
            {shouldRenderPanel ? panels[item.key] : null}
          </div>
        );
      })}
    </div>
  );
}
