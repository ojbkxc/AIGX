import { CheckCircle2, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { AltchaState } from '../hooks/useAltcha';

/**
 * 机器人校验（ALTCHA proof-of-work）状态块 —— 登录页 / 注册页共用。
 *
 * 只负责显示与「失败后点击重试」；领题与求解在 `useAltcha` 里。
 * `state === 'disabled'` 时（后端开关关闭）整块不渲染。
 */
export default function AltchaWidget({
  state,
  onRetry,
}: {
  state: AltchaState;
  onRetry: () => void;
}): JSX.Element | null {
  const { t } = useTranslation();
  if (state === 'disabled') return null;

  const label =
    state === 'verifying'
      ? t('验证中…')
      : state === 'verified'
        ? t('验证成功')
        : t('验证失败，请重试');

  return (
    <div
      role={state === 'error' ? 'button' : undefined}
      tabIndex={state === 'error' ? 0 : undefined}
      onClick={state === 'error' ? onRetry : undefined}
      // role="button" + tabIndex 只是让元素进 Tab 序列；不补键盘处理的话
      // 键盘用户 Tab 上来按 Enter/Space 毫无反应——"验证失败，请重试"对
      // 纯键盘用户等于死路。
      onKeyDown={
        state === 'error'
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
                // Space 默认会滚动页面，必须拦
                e.preventDefault();
                onRetry();
              }
            }
          : undefined
      }
      className={`captcha-status captcha-status--${state}`}
    >
      {state === 'verifying' ? <span className="btn-spinner" aria-hidden="true" />
        : state === 'verified' ? <CheckCircle2 size={16} aria-hidden="true" />
        : <RefreshCw size={15} aria-hidden="true" />}
      <span>{label}</span>
    </div>
  );
}
