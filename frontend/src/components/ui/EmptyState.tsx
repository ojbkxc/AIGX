import React from 'react';
import { useTranslation } from 'react-i18next';
import { Compass, Inbox } from 'lucide-react';
import { cn } from '../../lib/utils';

export interface EmptyStateProps {
  /** 变体：'default' 轻量空状态占位；'guide' 新手引导型（标题 + 引导文案 + 行动 + 补充行）。默认 'default' */
  variant?: 'default' | 'guide';
  /** default 变体：空状态文案 */
  message?: string;
  /** guide 变体：主标题（已翻译或用 i18n key） */
  title?: string;
  /** guide 变体：引导说明文案 */
  hint?: string;
  /** 自定义图标：传 ReactNode（推荐 lucide 图标）；为兼容历史调用方，string（emoji）也接受 */
  icon?: React.ReactNode;
  /** 主行动（如「创建渠道」按钮） */
  action?: React.ReactNode;
  /** guide 变体：补充说明行（如前往文档链接） */
  footer?: React.ReactNode;
  className?: string;
}

/**
 * EmptyState — 空状态占位组件，两个变体：
 * - `default`：轻量占位，复用 App.css 的 empty-state 样式。默认图标为 lucide
 *   的 Inbox（替代旧 emoji 📭）；调用方若仍传字符串 emoji 也能渲染，但新代码请
 *   直接传 <LucideIcon size={32} /> 之类的节点。
 * - `guide`：新手引导型（原 GuideEmptyState），面向首次使用场景，提供
 *   标题 + 引导文案 + 行动按钮 + 补充链接 的完整引导结构。默认图标为 lucide
 *   的 Compass（替代旧 emoji 🧭）。
 * 样式均在 App.css（.empty-state 与 .guide-empty 两族）。
 */
export default function EmptyState({
  variant = 'default',
  message,
  title,
  hint,
  icon,
  action,
  footer,
  className
}: EmptyStateProps) {
  const { t } = useTranslation();

  if (variant === 'guide') {
    const iconNode: React.ReactNode = icon ?? <Compass size={40} strokeWidth={1.6} aria-hidden="true" />;
    return (
      <div className={cn('guide-empty', className)}>
        <div className="guide-empty-icon" aria-hidden="true">{iconNode}</div>
        <h3 className="guide-empty-title">{title}</h3>
        {hint && <p className="guide-empty-hint">{hint}</p>}
        {action && <div className="guide-empty-action">{action}</div>}
        {footer && <div className="guide-empty-footer">{footer}</div>}
        <span className="sr-only">{t('暂无数据')}</span>
      </div>
    );
  }

  const iconNode: React.ReactNode = icon ?? <Inbox size={32} strokeWidth={1.6} aria-hidden="true" />;
  return (
    <div className={cn('empty-state', className)}>
      <div className="empty-state-icon">{iconNode}</div>
      <p>{message}</p>
      {action}
    </div>
  );
}
