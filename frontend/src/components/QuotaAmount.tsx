import { useTranslation } from 'react-i18next';
import { quotaDisplay, type QuotaValue } from '../lib/quotaDisplay';

/** Exact values remain accessible even where the layout uses a condensed value. */
export default function QuotaAmount({ value, unit = false, showExact = false, signed = false }: {
  value: QuotaValue;
  unit?: boolean;
  showExact?: boolean;
  signed?: boolean;
}): JSX.Element {
  const { t, i18n } = useTranslation();
  const { compact, exact } = quotaDisplay(value, i18n.language, signed);
  if (exact === '—') return <span>—</span>;
  const exactLabel = `${exact} ${t('额度')}`;
  if (compact === exact) return <span>{unit ? exactLabel : exact}</span>;
  return (
    <span title={exactLabel}>
      <span aria-hidden="true">{compact}{unit ? ` ${t('额度')}` : ''}</span>
      {showExact
        ? <small className="quota-exact-label"> ({exactLabel})</small>
        : <span className="sr-only">{exactLabel}</span>}
    </span>
  );
}
