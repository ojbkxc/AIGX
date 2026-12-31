import { useEffect, useRef, useState } from 'react';
import Button from '../../../components/ui/Button';
import { canRenew } from '../renewSelected';
import type { Account } from '../types';
import { useCellsT } from './utils';
import './cells.css';

export type MoreMenuItem = {
  key: string;
  label: string;
  onSelect?: () => void;
  disabled?: boolean;
  danger?: boolean;
  hidden?: boolean;
  title?: string;
};

export type MoreMenuProps = {
  account: Account;
  disabled?: boolean;
  onToggleStatus?: (account: Account, nextEnabled: boolean) => void;
  onMoveFirst?: (account: Account) => void;
  atFront?: boolean;
  onSettings?: (account: Account) => void;
  onRefreshToken?: (account: Account) => void;
  onExport?: (account: Account) => void;
  onDelete?: (account: Account) => void;
  usageLoading?: boolean;
  onCancelUsage?: (account: Account) => void;
  extraItems?: MoreMenuItem[];
  /** 完全自定义菜单项（传入后忽略标准 A2A 项）。 */
  items?: MoreMenuItem[];
};

export default function MoreMenu({
  account,
  disabled = false,
  onToggleStatus,
  onMoveFirst,
  atFront = false,
  onSettings,
  onRefreshToken,
  onExport,
  onDelete,
  usageLoading = false,
  onCancelUsage,
  extraItems,
  items,
}: MoreMenuProps) {
  const t = useCellsT();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const enabled = account.status === 'active';
  const toggleable = account.status === 'active' || account.status === 'disabled';
  const maxConcurrent = Number(account.maxConcurrent) || 0;

  const standardItems: MoreMenuItem[] = [
    usageLoading && onCancelUsage
      ? { key: 'cancel-usage', label: t('取消余额查询'), onSelect: () => onCancelUsage(account) }
      : null,
    onToggleStatus
      ? {
          key: 'toggle-status',
          label: enabled ? t('禁用') : t('启用'),
          danger: true,
          disabled: !toggleable,
          title: toggleable ? undefined : t('当前状态不支持开关（待登录 / 已撤销请在操作列处理）'),
          onSelect: () => onToggleStatus(account, !enabled),
        }
      : null,
    onMoveFirst
      ? {
          key: 'move-first',
          label: t('设为首选'),
          disabled: atFront,
          title: atFront ? t('已在全局队列第一位') : t('仅将优先级调整到全局第一位，不改变启用状态'),
          onSelect: () => onMoveFirst(account),
        }
      : null,
    onSettings
      ? {
          key: 'concurrency',
          label: t('并发上限：{{value}}', { value: maxConcurrent > 0 ? maxConcurrent : t('不限') }),
          onSelect: () => onSettings(account),
        }
      : null,
    onRefreshToken
      ? { key: 'refresh-token', label: t('刷新 Token'), disabled: !canRenew(account), onSelect: () => onRefreshToken(account) }
      : null,
    onExport
      ? { key: 'export', label: t('导出账号'), onSelect: () => onExport(account) }
      : null,
    onDelete
      ? { key: 'delete', label: t('删除账号'), danger: true, onSelect: () => onDelete(account) }
      : null,
    ...(extraItems ?? []),
  ].filter((item): item is MoreMenuItem => item !== null && !item.hidden);

  const visibleItems = (items ?? standardItems).filter(item => !item.hidden);

  return (
    <div className="pa-dropdown" ref={rootRef}>
      <Button
        size="xs"
        variant="outline"
        disabled={disabled}
        title={t('更多操作')}
        aria-label={t('更多操作')}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        ⋯
      </Button>
      {open ? (
        <div className="pa-dropdown-panel" role="menu" aria-label={t('更多操作')} style={{ right: 0, left: 'auto' }}>
          {visibleItems.map(item => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              className="pa-dropdown-item"
              style={item.danger ? { color: 'var(--text-danger, #dc2626)' } : undefined}
              disabled={disabled || item.disabled}
              title={item.title}
              onClick={() => {
                setOpen(false);
                item.onSelect?.();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
