import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ensureGroupsI18n } from './groupsI18n';

ensureGroupsI18n();

export type LimitFilterValue = 'all' | 'normal' | 'limited';

export type LimitFilterBarProps = {
  value: LimitFilterValue;
  onChange: (next: LimitFilterValue) => void;
  counts?: { all: number; normal: number; limited: number };
  disabled?: boolean;
};

/** 限额分段：全部 / 正常 / 已限流（对齐 A2A 状态=禁用时置灰的 disabled 用法）。 */
export default function LimitFilterBar({ value, onChange, counts, disabled = false }: LimitFilterBarProps) {
  const { t } = useTranslation();
  const options: Array<{ value: LimitFilterValue; label: string }> = [
    { value: 'all', label: t('全部') },
    { value: 'normal', label: t('正常') },
    { value: 'limited', label: t('已限流') },
  ];
  return (
    <div className="pa-limit-filter" role="group" aria-label={t('限额筛选')}>
      {options.map(option => {
        const active = value === option.value;
        const count = counts?.[option.value];
        return (
          <button
            key={option.value}
            type="button"
            className={`pa-segment-btn${active ? ' is-active' : ''}`}
            aria-pressed={active}
            disabled={disabled}
            onClick={() => { if (!active) onChange(option.value); }}
          >
            {option.label}
            {count !== undefined ? ` (${count})` : ''}
          </button>
        );
      })}
    </div>
  );
}

export type SelectAllFilteredButtonProps = {
  total: number;
  selectedCount: number;
  onSelectAll: () => Promise<void>;
  onClear: () => void;
};

/** 跨页「选择全部筛选结果」按钮：调用页面的 onSelectAll（页面内用 selectAccountIds 取全量 ID）。 */
export function SelectAllFilteredButton({ total, selectedCount, onSelectAll, onClear }: SelectAllFilteredButtonProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const allSelected = total > 0 && selectedCount >= total;

  const handleSelectAll = async () => {
    setBusy(true);
    setError('');
    try {
      await onSelectAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('全选失败'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pa-select-filtered" role="group" aria-label={t('筛选结果选择')}>
      <span className="pa-selected-count">{t('已选 {{count}} 个', { count: selectedCount })}</span>
      <button type="button" className="btn btn-outline btn-xs" disabled={busy || total === 0 || allSelected}
        onClick={() => void handleSelectAll()}>
        {busy ? t('选择中…') : t('选择全部 {{total}} 个筛选结果', { total })}
      </button>
      <button type="button" className="btn btn-ghost btn-xs" disabled={busy || selectedCount === 0} onClick={onClear}>
        {t('清空选择')}
      </button>
      {error ? <span role="alert" className="pa-error-text">{error}</span> : null}
    </div>
  );
}
