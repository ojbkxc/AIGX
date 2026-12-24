import { useTranslation } from 'react-i18next';
import { ensureGroupsI18n } from './groupsI18n';

ensureGroupsI18n();

export type FilterSummaryProps = {
  providerCount: number;
  rowCount: number;
  selectedCount?: number;
  hiddenSelectedCount?: number;
  onClearFilters?: () => void;
};

/** 当前筛选摘要「N 家 · M 行」（S9/S11）：附带已选与隐藏已选提示。 */
export default function FilterSummary({
  providerCount, rowCount, selectedCount, hiddenSelectedCount = 0, onClearFilters,
}: FilterSummaryProps) {
  const { t } = useTranslation();
  return (
    <div className="pa-filter-summary" style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
      <span>{t('当前显示 {{providers}} 家 · {{rows}} 行', { providers: providerCount, rows: rowCount })}</span>
      {selectedCount !== undefined ? <span>{t('已选 {{count}} 个', { count: selectedCount })}</span> : null}
      {hiddenSelectedCount > 0 ? <span role="status">{t('有 {{count}} 个已选账号被筛选隐藏', { count: hiddenSelectedCount })}</span> : null}
      {onClearFilters ? (
        <button type="button" className="btn btn-ghost btn-xs" onClick={onClearFilters}>{t('清除筛选')}</button>
      ) : null}
    </div>
  );
}
