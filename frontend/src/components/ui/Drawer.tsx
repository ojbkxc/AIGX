/**
 * Drawer — 右侧滑出抽屉原语（Vercel/Linear 式精密控制台）。
 *
 * 与 ui Modal 共用同一套键盘可达性口径：
 *   - createPortal 挂到 body：不受父级 overflow / 布局裁剪影响；
 *   - 遮罩 + 右侧贴边定位，宽度变体 sm/md/lg（或自定义 width）；
 *   - Esc 关闭复用 useDialogBehavior —— 模块级弹窗栈，多层浮层时
 *     Esc 只关栈顶，不会两层一起关；
 *   - Tab 焦点圈定：焦点在抽屉内循环，不会跑到背景页；
 *   - 打开时锁定 body 滚动（按打开顺序嵌套锁/解锁，关闭后还原原值）；
 *   - 关闭时还原打开前的焦点元素。
 *
 * 层级：抽屉遮罩固定 z-index 990 —— 低于 ui Modal / ConfirmDialog（1000+），
 * 抽屉里再开确认框/弹窗时，浮层稳定压在抽屉之上。
 *
 * 只提供固定件（标题 / 关闭按钮 / footer），内容由 children 决定。
 */
import React, { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { useDialogBehavior } from '../../lib/useDialogBehavior';
import './Drawer.css';

export type DrawerSize = 'sm' | 'md' | 'lg';

export interface DrawerProps {
  open: boolean;
  onClose: () => void;
  /** 抽屉标题（同时作为 dialog 的可访问名称） */
  title?: React.ReactNode;
  /** 标题下的一行说明（可选） */
  subtitle?: React.ReactNode;
  children: React.ReactNode;
  /** 底部操作区（可选；不传则不渲染 footer） */
  footer?: React.ReactNode;
  size?: DrawerSize;
  /** 点遮罩是否关闭，默认 true */
  closeOnOverlayClick?: boolean;
  /** 提交/处理进行中时禁止一切关闭通道（Esc / × / 遮罩），默认 false */
  disabledClose?: boolean;
  /** 无标题时给 dialog 的可访问名称 */
  ariaLabel?: string;
}

/** 抽屉内可聚焦元素选择器（与 ui Modal 同口径） */
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

/** 滚动锁计数：多个抽屉叠加时按打开顺序解锁，避免提前恢复 overflow */
let scrollLockDepth = 0;
let prevBodyOverflow = '';

export default function Drawer({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
  size = 'md',
  closeOnOverlayClick = true,
  disabledClose = false,
  ariaLabel,
}: DrawerProps): JSX.Element | null {
  const { t } = useTranslation();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  /** 打开前的焦点元素：关闭时还原，键盘用户不丢位置 */
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  // Esc 关闭：交给 useDialogBehavior（模块级弹窗栈，只关栈顶）
  useDialogBehavior({ open, onClose, disabled: disabledClose });

  // 滚动锁 / Tab 焦点圈定 / 焦点还原
  useEffect(() => {
    if (!open) return undefined;
    restoreFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (scrollLockDepth === 0) {
      prevBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    }
    scrollLockDepth += 1;
    const onKey = (e: KeyboardEvent): void => {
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
    // 逐帧聚焦面板：不抢抽屉内部已有焦点（如表单 autoFocus 的输入框）
    const raf = requestAnimationFrame(() => {
      if (panelRef.current && !panelRef.current.contains(document.activeElement)) {
        panelRef.current.focus();
      }
    });
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('keydown', onKey);
      scrollLockDepth = Math.max(0, scrollLockDepth - 1);
      if (scrollLockDepth === 0) {
        document.body.style.overflow = prevBodyOverflow;
      }
      restoreFocusRef.current?.focus?.();
      restoreFocusRef.current = null;
    };
  }, [open]);

  if (!open) return null;

  return createPortal(
    <div
      className="ui-drawer-overlay"
      onClick={closeOnOverlayClick && !disabledClose ? onClose : undefined}
      role="dialog"
      aria-modal="true"
      aria-labelledby={title ? titleId : undefined}
      aria-label={title ? undefined : ariaLabel}
    >
      <div
        ref={panelRef}
        className={`ui-drawer-panel ui-drawer-panel--${size}`}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ui-drawer-header">
          <div className="ui-drawer-heading">
            {title !== undefined && (
              <h2 id={titleId} className="ui-drawer-title">
                {title}
              </h2>
            )}
            {subtitle !== undefined && <p className="ui-drawer-subtitle">{subtitle}</p>}
          </div>
          <button
            type="button"
            className="ui-drawer-close"
            onClick={onClose}
            disabled={disabledClose}
            aria-label={t('关闭')}
          >
            <X size={15} />
          </button>
        </div>
        <div className="ui-drawer-body">{children}</div>
        {footer !== undefined && <div className="ui-drawer-footer">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}
