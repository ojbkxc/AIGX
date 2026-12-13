import { useId, useState, type ReactNode } from 'react';
import { ChevronDown, SlidersHorizontal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import './FilterDisclosure.css';

interface FilterDisclosureProps {
  children: ReactNode;
  /** Quick search and actions that should remain available when collapsed. */
  primary?: ReactNode;
  /** Page-specific layout for the advanced controls. */
  panelClassName?: string;
  defaultOpen?: boolean;
  activeCount?: number;
}

export default function FilterDisclosure({
  children, primary, panelClassName, defaultOpen = true, activeCount = 0,
}: FilterDisclosureProps) {
  const { t } = useTranslation();
  const id = useId();
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div className="filter-disclosure">
      <div className="filter-disclosure-bar">
        {primary}
        <button
          type="button"
          className="filter-disclosure-toggle btn btn-outline btn-sm"
          aria-label={t('筛选')}
          aria-expanded={open}
          aria-describedby={activeCount > 0 ? `${id}-count` : undefined}
          aria-controls={id}
          onClick={() => setOpen((value) => !value)}
        >
          <SlidersHorizontal size={15} aria-hidden="true" />
          {t('筛选')}
          {activeCount > 0 && <span id={`${id}-count`} className="filter-disclosure-count">{activeCount}</span>}
          <ChevronDown size={14} className="filter-disclosure-chevron" aria-hidden="true" />
        </button>
      </div>
      {/* Keep controls mounted to preserve draft values and avoid reloading data. */}
      <div id={id} className={['filter-disclosure-panel', panelClassName].filter(Boolean).join(' ')} hidden={!open}>
        {children}
      </div>
    </div>
  );
}
