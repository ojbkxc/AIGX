import React, { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { overlayAboveModalsZIndex } from './ui/Modal';
import { useDialogBehavior } from '../lib/useDialogBehavior';

export interface ConfirmState {
  message: React.ReactNode;
  title?: React.ReactNode;
  confirmText?: string;
  danger?: boolean;
  /** 敏感操作二次认证：渲染密码输入框，值传给 onConfirm(password) */
  requirePassword?: boolean;
  onConfirm?: (password?: string) => void | Promise<void>;
}

export interface ConfirmDialogProps {
  state: ConfirmState | null;
  onClose?: () => void;
}

/**
 * ConfirmDialog — 通用确认弹窗，替换原生 window.confirm。
 * 用法：
 *   const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
 *   // 触发：setConfirmState({ message, title, confirmText, onConfirm })
 *   // 渲染：<ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
 *
 * onConfirm 返回 Promise 时按钮显示 loading 并防重复点击，完成后才关闭。
 * 取消按钮 autoFocus（回车不会误触危险操作）。
 * 样式复用 App.css 的 modal-* 类，保持玻璃拟态风格。
 * 原生 confirm 在 iframe / Electron 容器中可能静默失败，统一改用组件弹窗。
 */
export default function ConfirmDialog({ state, onClose }: ConfirmDialogProps): JSX.Element | null {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const [password, setPassword] = useState('');
  const [passwordError, setPasswordError] = useState('');
  // Escape 处理读 ref 而非闭包里的 confirming：keydown 监听器只在 state
  // 变化时重建，闭包捕获的 confirming 恒为 false，导致「确认进行中按 Esc
  // 仍会关闭弹窗、请求却继续跑」。
  const confirmingRef = useRef(false);
  confirmingRef.current = confirming;
  const dialogRef = useRef<HTMLDivElement>(null);
  /** 遮罩层级（P1-5）：在 open 的 effect 里按当前 ui Modal 栈顶分配，
   *  否则从 Modal 内部触发的确认框会被压在弹窗遮罩下（看不见/点不到）。 */
  const [overlayZ, setOverlayZ] = useState(1000);
  /** 打开前的焦点元素：关闭时还原，避免键盘用户"丢失位置" */
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  // useId 生成 aria-labelledby / 密码字段关联 id：固定 id 在嵌套弹窗时会撞，
  // 且密码 <label> 无 htmlFor 时点标签不聚焦。
  const reactId = useId();
  const titleId = `confirm-dialog-title-${reactId}`;
  const passwordId = `confirm-dialog-password-${reactId}`;
  const passwordHintId = `confirm-dialog-password-hint-${reactId}`;

  // Esc 关闭接入模块级弹窗栈（FE-02）：ConfirmDialog 叠在 ui Modal /
  // 自绘抽屉之上时，Esc 只关栈顶（确认框自身），不会把底层弹窗一起关掉
  // （原先自己挂 document keydown、不在栈里，两层监听器同帧各关各的）。
  // 确认进行中（confirming）不响应 Esc；此时 token 仍留在栈顶，底层弹窗
  // 同样不会响应 Esc，避免请求在后台跑而弹窗先消失。
  useDialogBehavior({
    open: !!state,
    onClose: () => {
      if (!confirmingRef.current) onClose?.();
    },
  });

  // 打开时逐帧触发入场动画；Tab 焦点圈定（Esc 已交给 useDialogBehavior）
  useEffect(() => {
    if (state) {
      setConfirming(false);
      setPassword('');
      setPasswordError('');
      // P1-5：跟随当前已打开的 ui Modal 层级（栈顶 +1）；effect 在 Modal 的
      // open effect 之后执行，同帧内多层也能拿到正确的 depth。
      setOverlayZ(overlayAboveModalsZIndex());
      // 记录当前焦点，关闭后还原
      restoreFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const raf = requestAnimationFrame(() => {
        // 无密码框时把焦点移到取消按钮（回车不会误触危险操作）；
        // 有密码框时 input 自己的 autoFocus 负责
        if (!state.requirePassword) {
          const cancel = dialogRef.current?.querySelector<HTMLElement>('[data-confirm-cancel]');
          cancel?.focus();
        }
      });
      const onKey = (e: KeyboardEvent): void => {
        // 焦点陷阱：Tab 在弹窗内循环，避免焦点跑到背景页
        if (e.key === 'Tab' && dialogRef.current) {
          const focusable = dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
          );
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
        }
      };
      document.addEventListener('keydown', onKey);
      return () => {
        cancelAnimationFrame(raf);
        document.removeEventListener('keydown', onKey);
        // 关闭时还原焦点
        restoreFocusRef.current?.focus?.();
        restoreFocusRef.current = null;
      };
    }
    return undefined;
  }, [state]);

  if (!state) return null;

  const { message, title, confirmText, danger, requirePassword, onConfirm } = state;
  const confirmLabel = confirmText || t('确定');
  const titleLabel = title || t('确认');

  const handleClose = (): void => {
    if (confirming) return;
    onClose?.();
  };

  const handleConfirm = async (): Promise<void> => {
    if (confirming) return;
    if (requirePassword && !password.trim()) {
      setPasswordError(t('请输入登录密码'));
      return;
    }
    // onConfirm **同步**抛错（校验不通过、缺前置条件）也必须走同一条错误通道：
    // 它在 async 函数里抛出会变成 rejected promise，调用方写的是
    // `void handleConfirm()`，于是异常被丢掉——弹窗不关、也没有任何文案，
    // 用户只看到按钮从「处理中…」恢复，以为操作成功。
    let result: void | Promise<void>;
    try {
      result = requirePassword ? onConfirm?.(password) : onConfirm?.();
    } catch (err) {
      setPasswordError(err instanceof Error ? err.message : String(err));
      return;
    }
    // 异步确认：loading 中防重复点击/关闭，完成后再关弹窗
    if (result instanceof Promise) {
      setConfirming(true);
      setPasswordError('');
      try {
        await result;
        onClose?.();
      } catch (err) {
        // 确认失败**不能静默关闭**：保留弹窗并把后端错误显示出来，
        // 用户才能改正（如密码错误）或重试。原来的 finally 无条件关闭
        // 会让失败看起来像成功。
        setPasswordError(err instanceof Error ? err.message : String(err));
      } finally {
        setConfirming(false);
      }
      return;
    }
    onClose?.();
  };

  return (
    <div
      className="modal-overlay confirm-dialog-overlay"
      onClick={handleClose}
      style={{ zIndex: overlayZ }}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <div
        ref={dialogRef}
        className={`modal confirm-dialog-modal${danger ? ' confirm-dialog-modal--danger' : ''}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div className="confirm-dialog-heading">
            {danger && (
              <span className="confirm-dialog-icon" aria-hidden="true">
                <AlertTriangle size={18} />
              </span>
            )}
            <h3 id={titleId}>{titleLabel}</h3>
          </div>
          <button className="modal-close" onClick={handleClose} aria-label={t('关闭')}>
            &times;
          </button>
        </div>
        <div className="modal-body" style={{ fontSize: 13.5, lineHeight: 1.6, color: 'var(--text-main)' }}>
          {message}
          {/* 错误提示放在 body 顶层：不只在「需要密码」时才显示。
              非密码确认（删除定价 / 清空记录等）的失败也必须可见，
              否则按钮从「处理中…」恢复、弹窗不关、却没有任何文案，
              用户会以为操作成功或卡死。 */}
          {passwordError && (
            <div className="error-message" style={{ marginTop: 10 }}>{passwordError}</div>
          )}
          {requirePassword && (
            <div className="form-group" style={{ marginTop: 12, marginBottom: 0 }}>
              <label htmlFor={passwordId}>{t('登录密码确认')}</label>
              <input
                id={passwordId}
                className="form-input"
                type="password"
                autoFocus
                autoComplete="current-password"
                aria-describedby={passwordHintId}
                value={password}
                disabled={confirming}
                placeholder={t('请输入当前登录密码')}
                onChange={(e) => { setPassword(e.target.value); setPasswordError(''); }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') { e.preventDefault(); void handleConfirm(); }
                }}
              />
              <span id={passwordHintId} className="form-hint" style={{ marginTop: 6 }}>{t('敏感操作需验证身份，密码不会存储')}</span>
            </div>
          )}
        </div>
        <div className="modal-footer">
          <button
            className="btn btn-outline"
            data-confirm-cancel
            onClick={handleClose}
            disabled={confirming}
          >
            {t('取消')}
          </button>
          <button
            className={danger ? 'btn btn-danger' : 'btn btn-primary'}
            onClick={() => void handleConfirm()}
            disabled={confirming}
          >
            {confirming && <Loader2 size={14} className="confirm-dialog-spin" />}
            {confirming ? t('处理中…') : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
