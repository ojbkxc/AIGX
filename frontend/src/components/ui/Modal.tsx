/**
 * Modal — 统一弹窗原语。
 *
 * 把各弹窗各自手写的遮罩 / 定位 / Esc / 焦点管理收进一个组件：
 *   - createPortal 挂到 body：弹窗不受父级 overflow / 布局裁剪影响；
 *   - 遮罩 + 居中定位，尺寸变体 sm/md/lg/xl；
 *   - Esc 关闭复用 useDialogBehavior —— 它带模块级弹窗栈，多层弹窗时
 *     Esc 只关栈顶，不会两层一起关、丢掉用户正在改的草稿；
 *   - Tab 焦点圈定：焦点在弹窗内循环，不会跑到背景页；
 *   - 打开时锁定 body 滚动（按打开顺序嵌套锁/解锁，关闭后还原原值）；
 *   - z-index 按打开顺序叠加，后开的弹窗压在上层。
 *
 * 只提供固定件（标题 / 关闭按钮 / footer），内容由 children 决定。
 */
import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useDialogBehavior } from '../../lib/useDialogBehavior';
import './Modal.css';

export type ModalSize = 'sm' | 'md' | 'lg' | 'xl';

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  /** 弹窗标题（同时作为 dialog 的可访问名称） */
  title?: React.ReactNode;
  children: React.ReactNode;
  /** 底部操作区（可选；不传则不渲染 footer） */
  footer?: React.ReactNode;
  size?: ModalSize;
  /** 点遮罩是否关闭，默认 true */
  closeOnOverlayClick?: boolean;
  /** 提交/处理进行中时禁止一切关闭通道（Esc / × / 遮罩），默认 false。
   *  各页面原先只禁底栏按钮，Esc/× 仍能关闭，请求继续跑而失败写到已关闭的
   *  弹窗里（FE-08）；由调用方把 saving 状态透传到这里统一挡住。 */
  disabledClose?: boolean;
  /** 无标题时给 dialog 的可访问名称 */
  ariaLabel?: string;
  /** 面板容器附加类名（如 A2A 双栏设置弹窗外壳） */
  className?: string;
}

/** 弹窗内可聚焦元素选择器（含 select/textarea：表单弹窗的主要控件类型） */
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

/** 模块级打开计数：z-index 按打开顺序叠加，与 Esc 栈同序 */
let modalDepth = 0;
/** 仅在第一层弹窗打开时记录原始 body overflow，最后一层关闭时才还原 */
let savedBodyOverflow: string | null = null;

/**
 * 供**非栈内**遮罩（如 ConfirmDialog，自绘 `.modal-overlay`）使用的层级：
 * 始终压在当前已打开的 ui Modal 之上（栈顶 +1）。
 *
 * 背景（UI-AUDIT-2 P1-5）：ui Modal 的内联层从 1000+depth（≥1001）起算，
 * 而 ConfirmDialog 的固定 z-index 是 1000 —— 从 Modal 内部触发的删除确认
 * 永远被渲染在弹窗遮罩之后，用户看不到也点不到（模型管理→覆盖管理→删除）。
 */
export function overlayAboveModalsZIndex(): number {
  return 1000 + modalDepth + 1;
}

export default function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  size = 'md',
  closeOnOverlayClick = true,
  disabledClose = false,
  ariaLabel,
  className,
}: ModalProps): JSX.Element | null {
  const { t } = useTranslation();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  /** 打开前的焦点元素：关闭时还原，键盘用户不丢位置 */
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  /** 当前弹窗的 z-index 层级（在 open 的 effect 里分配） */
  const [depth, setDepth] = useState(0);

  // Esc 关闭：交给 useDialogBehavior（模块级弹窗栈，只关栈顶）
  useDialogBehavior({ open, onClose, disabled: disabledClose });

  // 滚动锁 / Tab 焦点圈定 / 焦点还原 / z-index 分配
  useEffect(() => {
    if (!open) return undefined;
    const d = ++modalDepth;
    setDepth(d);
    restoreFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (d === 1) {
      savedBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    }
    const onKey = (e: KeyboardEvent): void => {
      // 焦点圈定：Tab 在弹窗内循环，焦点不会跑到背景页
      if (e.key !== 'Tab' || !panelRef.current) return;
      const focusable = panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
      if (focusable.length === 0) return;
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
    // 逐帧聚焦面板：不抢弹窗内部已有焦点（如表单 autoFocus 的输入框）
    const raf = requestAnimationFrame(() => {
      if (panelRef.current && !panelRef.current.contains(document.activeElement)) {
        panelRef.current.focus();
      }
    });
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('keydown', onKey);
      modalDepth = Math.max(0, modalDepth - 1);
      if (modalDepth === 0) {
        document.body.style.overflow = savedBodyOverflow ?? '';
        savedBodyOverflow = null;
      }
      // 关闭时还原焦点
      restoreFocusRef.current?.focus?.();
      restoreFocusRef.current = null;
    };
  }, [open]);

  if (!open) return null;

  return createPortal(
    <div
      className="ui-modal-overlay"
      style={{ zIndex: 1000 + depth }}
      onClick={closeOnOverlayClick && !disabledClose ? onClose : undefined}
      role="dialog"
      aria-modal="true"
      aria-labelledby={title ? titleId : undefined}
      aria-label={title ? undefined : ariaLabel}
    >
      <div
        ref={panelRef}
        className={`ui-modal-panel ui-modal-panel--${size}${className ? ` ${className}` : ''}`}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ui-modal-header">
          {title !== undefined && (
            <h2 id={titleId} className="ui-modal-title">
              {title}
            </h2>
          )}
          <button type="button" className="ui-modal-close" onClick={onClose} disabled={disabledClose} aria-label={t('关闭')}>
            &times;
          </button>
        </div>
        <div className="ui-modal-body">{children}</div>
        {footer !== undefined && <div className="ui-modal-footer">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}
