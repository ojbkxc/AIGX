/**
 * BulkActionBar — 批量操作浮条（共享原语）。
 *
 * 「批量仅在选中后展开」的统一口径：selectedCount <= 0 时不渲染任何节点，
 * 选中后吸底显示已选数量、取消选择与操作按钮。
 *
 * - 默认吸在视口底部（sticky），移动端自动抬到 MobilePrimaryNav 之上并
 *   为按钮提供 44px 触控高度；桌面端吸底并右对齐操作区。
 * - 无障碍：role="region" + aria-label（默认「批量操作」），数量用
 *   aria-live="polite" 播报，取消选择按钮有明确文案。
 * - 可复用既有 i18n 词条（批量操作 / 已选择 {{count}} 条 / 取消选择），
 *   不新增文案；文案可由调用方覆盖。
 *
 * 用法：
 *   <BulkActionBar selectedCount={ids.size} onClear={clear}>
 *     <Button variant="danger" onClick={removeSelected}>删除所选</Button>
 *   </BulkActionBar>
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { cn } from '../../lib/utils';
import './BulkActionBar.css';

export interface BulkActionBarProps {
  /** 已选数量：<= 0 时整条不渲染（批量操作不常驻占位） */
  selectedCount: number;
  /** 取消选择回调；不传则不渲染「取消选择」按钮 */
  onClear?: () => void;
  /** 自定义取消选择文案（默认「取消选择」） */
  clearLabel?: React.ReactNode;
  /** 批量操作按钮（通常为 Button / 原生 button） */
  children?: React.ReactNode;
  /** 区域可访问名称（默认「批量操作」） */
  ariaLabel?: string;
  className?: string;
}

export default function BulkActionBar({
  selectedCount,
  onClear,
  clearLabel,
  children,
  ariaLabel,
  className,
}: BulkActionBarProps): JSX.Element | null {
  const { t } = useTranslation();
  if (selectedCount <= 0) return null;

  return (
    <div
      className={cn('ui-bulk-bar', className)}
      role="region"
      aria-label={ariaLabel ?? t('批量操作')}
    >
      <span className="ui-bulk-bar-count" aria-live="polite">
        {t('已选择 {{count}} 条', { count: selectedCount })}
      </span>
      {onClear && (
        <button type="button" className="ui-bulk-bar-clear" onClick={onClear}>
          <X size={14} aria-hidden="true" />
          {clearLabel ?? t('取消选择')}
        </button>
      )}
      {children != null && <div className="ui-bulk-bar-actions">{children}</div>}
    </div>
  );
}
