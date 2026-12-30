/**
 * 工具栏「更多操作」下拉菜单（对齐 A2A PluginPageTools Popover）。
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MoreHorizontal } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { Button } from '../../components/ui';

export interface PluginPageToolsProps {
  checking?: boolean;
  disabled?: boolean;
  onRefresh: () => void;
  onCheckUpdates: () => void;
  onOpenSettings: () => void;
  onOpenInstall: () => void;
  onOpenDiagnostics: () => void;
  onOpenMissing?: () => void;
  onTaskCreate?: () => void;
  onOpenCollectorSync?: () => void;
}

export function PluginPageTools({
  checking = false,
  disabled = false,
  onRefresh,
  onCheckUpdates,
  onOpenSettings,
  onOpenInstall,
  onOpenDiagnostics,
  onOpenMissing,
  onTaskCreate,
  onOpenCollectorSync,
}: PluginPageToolsProps): JSX.Element {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const focusLast = useRef(false);
  const trigger = () => wrapRef.current?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
  const menuItems = () => Array.from(wrapRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);

  useEffect(() => {
    if (!open) return;
    const items = menuItems();
    items[focusLast.current ? items.length - 1 : 0]?.focus({ preventScroll: true });
    focusLast.current = false;
    const onDocClick = (event: Event) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        trigger()?.focus();
      }
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('focusin', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('focusin', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const actions: Array<{ label: string; disabled?: boolean; action: () => void }> = [
    ...(onTaskCreate ? [{ label: t('新建定时任务插件'), disabled, action: onTaskCreate }] : []),
    ...(onOpenCollectorSync ? [{ label: t('目录与同步'), disabled: false, action: onOpenCollectorSync }] : []),
    { label: checking ? t('检查中…') : t('检查更新'), disabled: disabled || checking, action: onCheckUpdates },
    { label: t('刷新'), disabled, action: onRefresh },
    { label: t('插件设置'), disabled, action: onOpenSettings },
    { label: t('安装插件'), disabled, action: onOpenInstall },
    ...(onOpenMissing ? [{ label: t('补全缺失插件'), disabled, action: onOpenMissing }] : []),
    { label: t('诊断信息'), disabled: false, action: onOpenDiagnostics },
    { label: t('前往安装管理'), disabled: false, action: () => navigate('/plugin-installations') },
    { label: t('插件总览'), disabled: false, action: () => navigate('/plugin-center') },
    { label: t('兼容矩阵'), disabled: false, action: () => navigate('/plugin-compatibility') },
    { label: t('A2A 插件系统'), disabled: false, action: () => navigate('/plugin-system') },
  ];

  return (
    <div className="plugins-popover-wrap" ref={wrapRef} onKeyDown={(event) => {
      if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      if (!open && event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      if (!open) {
        focusLast.current = event.key === 'ArrowUp';
        setOpen(true);
        return;
      }
      const items = menuItems();
      if (!items.length) return;
      const index = items.findIndex((item) => item === document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
      items[next].focus();
    }}>
      <Button
        variant="ghost"
        size="sm"
        aria-label={t('更多操作')}
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-haspopup="menu"
        onClick={() => setOpen((prev) => !prev)}
      >
        <MoreHorizontal size={16} aria-hidden="true" />
      </Button>
      {open && (
        <div id={menuId} className="plugins-popover-menu" role="menu" aria-label={t('更多操作')}>
          {actions.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="plugins-popover-item"
              disabled={item.disabled}
              onClick={() => {
                setOpen(false);
                trigger()?.focus();
                item.action();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
