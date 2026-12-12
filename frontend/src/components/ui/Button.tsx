import React from 'react';
import { cn } from '../../lib/utils';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  children: React.ReactNode;
  variant?: 'primary' | 'outline' | 'secondary' | 'danger' | 'ghost';
  /** xs：行内小件（22px）· sm：工具条（28px）· md：默认（32px） */
  size?: 'xs' | 'sm' | 'md';
  /** 提交/加载中：前置自旋圈并禁用按钮（保留原宽度，避免布局抖动） */
  loading?: boolean;
  className?: string;
  style?: React.CSSProperties;
  type?: 'button' | 'submit' | 'reset';
  onClick?: React.MouseEventHandler<HTMLButtonElement>;
  disabled?: boolean;
}

const variants = {
  primary: 'btn btn-primary',
  outline: 'btn btn-outline',
  secondary: 'btn btn-secondary',
  danger: 'btn btn-danger',
  ghost: 'btn btn-ghost',
};

const sizes = {
  xs: 'btn-xs',
  sm: 'btn-sm',
  md: '',
};

/**
 * Button — 复用 App.css 按钮体系的轻量封装。
 * variant: primary | outline | secondary | danger | ghost；size: xs | sm | md（默认 md）；
 * loading 时禁用并显示自旋圈。旧调用（不传 size / 传 'sm'）语义不变。
 */
export default function Button({
  children,
  variant = 'primary',
  size = 'md',
  loading = false,
  className,
  style,
  type = 'button',
  onClick,
  disabled,
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(variants[variant] || variants.primary, sizes[size], className)}
      style={style}
      onClick={onClick}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading && <span className="btn-spinner" aria-hidden="true" />}
      {children}
    </button>
  );
}
