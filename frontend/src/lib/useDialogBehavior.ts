import { type RefObject, useEffect, useRef } from 'react';

export interface UseDialogBehaviorOptions {
  /** 弹窗是否打开；false 时不绑定任何监听 */
  open: boolean;
  /** Esc 关闭回调 */
  onClose: () => void;
  /** 设为 true 时不响应 Esc（例如异步提交进行中），默认 false */
  disabled?: boolean;
}

/**
 * 模块级弹窗栈：后打开的弹窗压在栈顶，Esc 只关栈顶那一个。
 *
 * 没有这层保护时，两层弹窗（如「账号设置」上的「限制器编辑」）都会各自
 * 在 document 上监听 Esc —— stopPropagation 拦不住挂在同一节点上的兄弟
 * 监听器，按一次 Esc 两层一起关，用户正在改的草稿直接丢掉。
 */
const openDialogs: object[] = [];

/**
 * useDialogBehavior — 弹窗键盘可达性的最小实现，口径对齐 ConfirmDialog：
 *   - open 时监听 document Escape 关闭（仅当自己是栈顶弹窗）；
 *   - 回调放 ref 里：调用方可以放心传内联新函数，也能读到最新闭包状态。
 *
 * 只做 Esc，不做焦点陷阱/初始聚焦：现有弹窗大多是表单 + autoFocus，
 * 强行聚焦会把用户的输入位置抢走；焦点还原也由各弹窗自己的逻辑承担。
 *
 * 用法：
 *   useDialogBehavior({ open: showModal, onClose: closeModal });
 *   <div className="modal-overlay" role="dialog" aria-modal="true">…</div>
 */
export function useDialogBehavior({ open, onClose, disabled = false }: UseDialogBehaviorOptions): void {
  // 监听器只在 open/disabled 变化时重建，若直接闭包捕获 onClose，会拿到
  // 首次渲染的旧回调（引用的 state 恒为初始值）。ref 保证始终调用最新回调。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const tokenRef = useRef<object>({});

  useEffect(() => {
    if (!open || disabled) return;
    const token = tokenRef.current;
    openDialogs.push(token);
    const onKey = (e: KeyboardEvent): void => {
      // 只有最上层弹窗响应 Esc
      if (openDialogs[openDialogs.length - 1] !== token) return;
      if (e.key === 'Escape') onCloseRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      const i = openDialogs.lastIndexOf(token);
      if (i >= 0) openDialogs.splice(i, 1);
    };
  }, [open, disabled]);
}

/** 可聚焦元素选择器（与 ui Modal 同口径） */
const TRAP_FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

/**
 * useFocusTrap — 自绘弹窗的最小焦点管理：打开时把焦点移入容器（容器需
 * tabIndex={-1}），Tab / Shift+Tab 在容器内循环。
 *
 * 供未迁移到 ui Modal 的自绘弹窗（AccountBatchDialog / LimiterGroupEditor /
 * ModelCapabilityDialog）使用，与 useDialogBehavior 的 Esc 弹窗栈互补，
 * 两者可同时挂在一个组件上（FE-24）。
 */
export function useFocusTrap(
  open: boolean,
  containerRef: RefObject<HTMLElement | null>,
  disabled = false,
): void {
  useEffect(() => {
    if (!open || disabled) return undefined;
    const raf = requestAnimationFrame(() => {
      const el = containerRef.current;
      if (el && !el.contains(document.activeElement)) el.focus();
    });
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Tab' || !containerRef.current) return;
      const focusable = containerRef.current.querySelectorAll<HTMLElement>(TRAP_FOCUSABLE);
      if (focusable.length === 0) {
        e.preventDefault();
        containerRef.current.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, containerRef, disabled]);
}