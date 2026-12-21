/**
 * 单页大列表的窗口化模式：页大小选「全部」时页面上可能有上千行，
 * 一次性全部塞进 DOM 会让滚动与筛选明显掉帧。
 *
 * - 纯函数 `longListWindow`：给定序号、滚动容器位置与行高，算出要渲染的区间
 *   和两端的占位高度（保持滚动条长度不变）；
 * - `useLongListWindow`：把上面那套接到真实滚动容器上（滚动/尺寸变化时重算）。
 *
 * 只在「超过阈值」时启用；行高不固定时调用方传 0 表示「无法测量」，此时退回全量。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

export interface LongListWindow {
  start: number;
  end: number;
  padTop: number;
  padBottom: number;
}

/**
 * 计算窗口。
 *
 * @param count 总行数
 * @param scrollTop 滚动容器当前 scrollTop
 * @param viewport 滚动容器可视高度
 * @param rowHeight 单行高度（0 = 未测量 → 全量）
 * @param overscan 视口上下各多渲染几行（防滚动白屏）
 * @param threshold 少于该行数时全量（避免小列表也做窗口化）
 */
export function longListWindow(
  count: number,
  scrollTop: number,
  viewport: number,
  rowHeight: number,
  overscan = 8,
  threshold = 200,
): LongListWindow {
  const total = Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0;
  if (total === 0) return { start: 0, end: 0, padTop: 0, padBottom: 0 };
  if (!(rowHeight > 0) || total <= threshold || !(viewport > 0)) {
    return { start: 0, end: total, padTop: 0, padBottom: 0 };
  }
  const top = Number.isFinite(scrollTop) && scrollTop > 0 ? scrollTop : 0;
  const first = Math.floor(top / rowHeight);
  const visible = Math.ceil(viewport / rowHeight) + 1;
  const start = Math.max(0, Math.min(total - 1, first - overscan));
  const end = Math.min(total, Math.max(start + 1, first + visible + overscan));
  return {
    start,
    end,
    padTop: start * rowHeight,
    padBottom: (total - end) * rowHeight,
  };
}

export interface UseLongListWindowOptions {
  count: number;
  /** 单行高度；传 0 表示未测量（全量渲染） */
  rowHeight: number;
  threshold?: number;
  overscan?: number;
}

export interface UseLongListWindowResult extends LongListWindow {
  /** 挂到滚动容器（`overflow: auto` 的那个元素）上 */
  scrollRef: React.RefCallback<HTMLDivElement>;
  /** 窗口化是否真的生效（未生效时 `start/end` 是全量，调用方不必特殊处理） */
  active: boolean;
  /** 行高测量：把第一行的真实高度回填进来（0 = 还没测到） */
  measureRef: React.RefCallback<HTMLTableRowElement>;
}

/** 未测量时的占位行高（只用于让窗口化先跑起来；真实高度测到后立刻替换）。 */
const UNMEASURED_ROW_HEIGHT = 44;

/**
 * 把滚动容器接到窗口计算上。窗口化未启用时 `scrollRef` 仍是稳定回调，
 * 调用方可以无条件挂载（不会改变非窗口化路径的 DOM 结构）。
 *
 * `rowHeight` 传 0 表示调用方还没测到行高：此时用 `UNMEASURED_ROW_HEIGHT`
 * 先跑一个保守窗口，但**只有在行数超过阈值时才这样做**，小列表仍全量渲染。
 */
export function useLongListWindow({ count, rowHeight, threshold = 200, overscan = 8 }: UseLongListWindowOptions): UseLongListWindowResult {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(0);
  const [measured, setMeasured] = useState(0);

  const scrollRef = useCallback((node: HTMLDivElement | null) => {
    setEl(node);
  }, []);

  const measureRef = useCallback((node: HTMLTableRowElement | null) => {
    if (!node) return;
    const height = node.getBoundingClientRect().height;
    if (Number.isFinite(height) && height > 0) {
      setMeasured((prev) => (Math.abs(prev - height) < 0.5 ? prev : height));
    }
  }, []);

  useEffect(() => {
    if (!el) return undefined;
    const sync = (): void => {
      setScrollTop(el.scrollTop);
      setViewport(el.clientHeight);
    };
    sync();
    el.addEventListener('scroll', sync, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(sync);
      observer.observe(el);
    } else {
      window.addEventListener('resize', sync);
    }
    return () => {
      el.removeEventListener('scroll', sync);
      observer?.disconnect();
      if (!observer) window.removeEventListener('resize', sync);
    };
  }, [el]);

  const effectiveHeight = rowHeight > 0 ? rowHeight : measured > 0 ? measured : (count > threshold ? UNMEASURED_ROW_HEIGHT : 0);

  const win = useMemo(
    () => longListWindow(count, scrollTop, viewport, effectiveHeight, overscan, threshold),
    [count, scrollTop, viewport, effectiveHeight, overscan, threshold],
  );
  const active = win.end - win.start < count;

  return { ...win, scrollRef, active, measureRef };
}
