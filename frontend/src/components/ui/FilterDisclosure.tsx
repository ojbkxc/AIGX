import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, SlidersHorizontal, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../lib/utils';
import './FilterDisclosure.css';

interface FilterDisclosureProps {
  children: ReactNode;
  /** Quick search and actions that should remain available when collapsed. */
  primary?: ReactNode;
  /** Page-specific layout for the advanced controls. */
  panelClassName?: string;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  activeCount?: number;
  onResetAdvanced?: () => void;
}

/** 窄屏判定：matchMedia 不可用（SSR / 旧 jsdom）时按桌面处理，避免初始化崩溃。 */
function prefersMobile(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(max-width: 767px)').matches;
}

export default function FilterDisclosure({
  children, primary, panelClassName, defaultOpen, onOpenChange, activeCount = 0, onResetAdvanced,
}: FilterDisclosureProps) {
  const { t } = useTranslation();
  const id = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // Read the viewport once so rotating the device never discards a manual toggle.
  const [open, setOpen] = useState(() => defaultOpen ?? !prefersMobile());

  const closeAndRestoreFocus = useCallback((): void => {
    setOpen(false);
    onOpenChange?.(false);
    toggle.current?.focus();
  }, [onOpenChange]);

  // 手机底部抽屉打开时支持 Esc 收起；仅当焦点在本组件内才响应，
  // 避免盖在上面的弹窗关掉时把筛选抽屉一起带走。
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (!prefersMobile()) return;
      if (!rootRef.current?.contains(document.activeElement)) return;
      closeAndRestoreFocus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, closeAndRestoreFocus]);

  return (
    <div ref={rootRef} className={cn('filter-disclosure', open && 'is-open')}>
      <div className="filter-disclosure-bar">
        {primary}
        <button
          type="button"
          ref={toggle}
          className="filter-disclosure-toggle btn btn-outline btn-sm"
          aria-label={t('筛选')}
          aria-expanded={open}
          aria-describedby={activeCount > 0 ? `${id}-count` : undefined}
          aria-controls={id}
          onClick={() => { setOpen(!open); onOpenChange?.(!open); }}
        >
          <SlidersHorizontal size={15} aria-hidden="true" />
          {t('筛选')}
          {activeCount > 0 && <span id={`${id}-count`} className="filter-disclosure-count" aria-live="polite">{activeCount}</span>}
          <ChevronDown size={14} className="filter-disclosure-chevron" aria-hidden="true" />
        </button>
        {activeCount > 0 && onResetAdvanced && (
          <button
            type="button" className="filter-disclosure-reset btn btn-sm"
            onClick={() => { onResetAdvanced(); toggle.current?.focus(); }}
          >
            <RotateCcw size={14} aria-hidden="true" />
            {t('重置高级筛选')}
          </button>
        )}
      </div>
      {/* 手机端将高级筛选面板变成底部抽屉：点遮罩收起（桌面端 CSS 隐藏）。 */}
      {open && (
        <div
          className="filter-disclosure-backdrop"
          aria-hidden="true"
          onClick={closeAndRestoreFocus}
        />
      )}
      {/* Keep controls mounted to preserve draft values and avoid reloading data. */}
      <div id={id} className={['filter-disclosure-panel', panelClassName].filter(Boolean).join(' ')} hidden={!open}>
        {children}
      </div>
    </div>
  );
}
