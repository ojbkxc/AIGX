/**
 * use-scroll-follow —— 聊天消息区的「跟随底部」滚动策略（线 B）。
 *
 * 对齐 DEMO-SPEC §5.3 的自动滚动范式：
 *   · `followBottom` 为 true 时，内容长高（流式增量 / 新消息）自动滚到底；
 *   · 用户向上滚（scrollTop 回退）→ 取消跟随，不再打扰阅读；
 *   · 滚回到距底 < 40px → 恢复跟随。
 *
 * 为什么用 `ResizeObserver` 而不是 `useEffect([messages])`：
 * 流式时消息数组每帧都是新引用，用 effect 依赖会每 delta 触发一次；而真正的
 * 「内容变高」信号是消息容器的尺寸变化 —— 用 RO 观察**内容元素**与**滚动
 * 容器**，只在尺寸真的变了时才贴底，天然对齐「滚动跟随」的语义。
 *
 * `contentRef` 是**回调 ref**：内容元素是条件渲染的（空态时不渲染消息列），
 * 用回调 ref 才能在它挂载/卸载时重建 RO 观察，避免「进页面时是空态、之后
 * 有了消息却永远不观察」的漏接。
 *
 * 返回的 `scrollRef` 要挂在**滚动容器**上（`overflow-y:auto` 的那个）；
 * `contentRef` 要挂在**被滚动的内层内容**上（尺寸随消息增长的那个）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

/** 距底小于此值视为「在底部」：恢复跟随 / 隐藏回底按钮 */
export const BOTTOM_THRESHOLD = 40;

export interface UseScrollFollowResult {
  /** 挂到滚动容器（overflow-y:auto）；回调 ref——节点替换时重绑监听（P2-2） */
  scrollRef: React.RefCallback<HTMLDivElement>;
  /** 挂到内层内容（尺寸随消息增长）；回调 ref */
  contentRef: React.RefCallback<HTMLDivElement>;
  /** 当前是否贴底（距底 < 40px）。回底按钮据此显隐。 */
  atBottom: boolean;
  /** 命令式滚到底（回底按钮点击 / 切会话后立即贴底） */
  scrollToBottom: () => void;
}

/** 距底距离（亚像素取整由调用方比较阈值时处理） */
function distanceFromBottom(el: HTMLElement): number {
  return el.scrollHeight - el.scrollTop - el.clientHeight;
}

export function useScrollFollow(): UseScrollFollowResult {
  /**
   * 滚动容器用 state 承载（回调 ref）：调试视图往返时 `.asst-scroll` 被卸载、
   * 返回时是**新节点**。若 scroll 监听只依赖 `[]`，它仍绑在已分离的旧节点上 →
   * atBottom 不再更新、回底按钮永不出现（P2-2 实测）。改用回调 ref + state，
   * 节点变化时 effect 重跑、重绑监听。
   */
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  /** 内容元素用 state 承载：回调 ref 变更时触发 RO effect 重跑 */
  const [contentEl, setContentEl] = useState<HTMLDivElement | null>(null);
  /** 是否跟随底部（默认 true：进页面/切会话就贴底） */
  const followRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);

  const scrollRef = useCallback((node: HTMLDivElement | null) => {
    setScrollEl(node);
  }, []);

  const contentRef = useCallback((node: HTMLDivElement | null) => {
    setContentEl(node);
  }, []);

  const scrollToBottom = useCallback(() => {
    const el = scrollEl;
    if (!el) return;
    followRef.current = true;
    setAtBottom(true);
    el.scrollTop = el.scrollHeight;
  }, [scrollEl]);

  /* 滚动监听：距底 < 40px 恢复跟随；否则取消跟随。passive 监听。
     依赖 scrollEl：节点替换（如调试视图往返）时重绑。 */
  useEffect(() => {
    const el = scrollEl;
    if (!el) return;
    const onScroll = (): void => {
      const bottom = distanceFromBottom(el) <= BOTTOM_THRESHOLD;
      followRef.current = bottom;
      setAtBottom(bottom);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [scrollEl]);

  /* 尺寸变化：内容或容器变高时，若在跟随态就贴底。
     jsdom 无 ResizeObserver 时跳过观察（单测不必为它打桩）。 */
  useEffect(() => {
    const el = scrollEl;
    if (!el) return;
    if (typeof ResizeObserver === 'undefined') return;
    const onResize = (): void => {
      if (!followRef.current) return;
      el.scrollTop = el.scrollHeight;
    };
    const ro = new ResizeObserver(onResize);
    ro.observe(el);
    if (contentEl) ro.observe(contentEl);
    return () => ro.disconnect();
  }, [scrollEl, contentEl]);

  return { scrollRef, contentRef, atBottom, scrollToBottom };
}
