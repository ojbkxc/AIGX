import React, { useId } from 'react';
import { cn } from '../../lib/utils';

export interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  /** 表单标签（可选） */
  label?: string;
  /** 输入提示文本 */
  hint?: string;
  /** 校验错误信息 */
  error?: string;
}

/**
 * Textarea — 多行文本输入，复用 App.css 的 .form-input 样式体系。
 *
 * id 口径同 Input：显式 `id` 优先，否则 `useId()` 兜底（不从 label 派生）。
 */
export default function Textarea({ label, hint, error, className, id, 'aria-describedby': ariaDescribedBy, ...rest }: TextareaProps) {
  const reactId = useId().replace(/:/g, '');
  const areaId = id ?? (label ? `textarea-${reactId}` : undefined);
  const message = error ?? hint;
  const messageId = message ? `textarea-msg-${reactId}` : undefined;
  const describedBy = [messageId, ariaDescribedBy].filter(Boolean).join(' ') || undefined;
  return (
    <div className="form-group">
      {label && <label htmlFor={areaId}>{label}</label>}
      <textarea
        id={areaId}
        className={cn('form-input', error && 'form-input-error', className)}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        {...rest}
      />
      {error ? (
        <span id={messageId} className="form-hint" style={{ color: 'var(--danger-color)' }}>{error}</span>
      ) : hint ? (
        <span id={messageId} className="form-hint">{hint}</span>
      ) : null}
    </div>
  );
}