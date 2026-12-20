import { useId, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, SlidersHorizontal, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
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

export default function FilterDisclosure({
  children, primary, panelClassName, defaultOpen, onOpenChange, activeCount = 0, onResetAdvanced,
}: FilterDisclosureProps) {
  const { t } = useTranslation();
  const id = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  // Read the viewport once so rotating the device never discards a manual toggle.
  const [open, setOpen] = useState(() => defaultOpen ?? !window.matchMedia?.('(max-width: 767px)').matches);

  return (
    <div className="filter-disclosure">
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
      {/* Keep controls mounted to preserve draft values and avoid reloading data. */}
      <div id={id} className={['filter-disclosure-panel', panelClassName].filter(Boolean).join(' ')} hidden={!open}>
        {children}
      </div>
    </div>
  );
}
