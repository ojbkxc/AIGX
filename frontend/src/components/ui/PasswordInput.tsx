import React, { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Eye, EyeOff } from 'lucide-react';
import { cn } from '../../lib/utils';

export interface PasswordInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> {
  /** 表单标签（可选，渲染为 form-group + label） */
  label?: string;
  /** 输入提示文本 */
  hint?: string;
  /** 校验错误信息（显示为红色提示） */
  error?: string;
}

/**
 * PasswordInput — 带明文切换的密码输入框。
 * 右侧眼睛按钮切换 type=password/text；复用 .form-input 体系，
 * 登录/注册/改密等场景防「输错一次全部重来」。
 *
 * id 口径同 Input：显式 `id` 优先，否则 `useId()` 兜底（不从 label 派生，
 * 避免同页两个「密码」字段产出重复 DOM id）。
 */
export default function PasswordInput({
  label,
  hint,
  error,
  className,
  id,
  'aria-describedby': ariaDescribedBy,
  ...rest
}: PasswordInputProps): JSX.Element {
  const [visible, setVisible] = useState(false);
  const { t } = useTranslation();
  const reactId = useId().replace(/:/g, '');
  const inputId = id ?? (label ? `pwd-${reactId}` : undefined);
  const message = error ?? hint;
  const messageId = message ? `pwd-msg-${reactId}` : undefined;
  const describedBy = [messageId, ariaDescribedBy].filter(Boolean).join(' ') || undefined;
  return (
    <div className="form-group">
      {label && <label htmlFor={inputId}>{label}</label>}
      <div className="password-input-wrap">
        <input
          id={inputId}
          type={visible ? 'text' : 'password'}
          className={cn('form-input password-input', error && 'form-input-error', className)}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          {...rest}
        />
        <button
          type="button"
          className="password-input-toggle"
          onClick={() => setVisible((v) => !v)}
          aria-label={visible ? t('隐藏密码') : t('显示密码')}
          aria-pressed={visible}
          title={visible ? t('隐藏密码') : t('显示密码')}
        >
          {visible ? <EyeOff size={14} /> : <Eye size={14} />}
        </button>
      </div>
      {error ? (
        <span id={messageId} className="form-hint" style={{ color: 'var(--danger-color)' }}>{error}</span>
      ) : hint ? (
        <span id={messageId} className="form-hint">{hint}</span>
      ) : null}
    </div>
  );
}
