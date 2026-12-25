import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { LoginFieldOption } from '../types';

export default function SearchableSelect({
  id,
  value,
  options,
  disabled,
  required,
  allowEmpty,
  placeholder,
  onChange,
}: {
  id?: string;
  value: string;
  options: LoginFieldOption[];
  disabled?: boolean;
  required?: boolean;
  allowEmpty?: boolean;
  placeholder?: string;
  onChange: (next: string) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(opt =>
      opt.label.toLowerCase().includes(q) || opt.value.toLowerCase().includes(q),
    );
  }, [options, query]);

  return (
    <div className="pa-searchable-select">
      <input
        type="search"
        className="pa-input"
        value={query}
        disabled={disabled}
        autoComplete="off"
        placeholder={placeholder ?? t('搜索选项…')}
        aria-label={t('搜索选项…')}
        onChange={event => setQuery(event.currentTarget.value)}
      />
      <select
        id={id}
        className="pa-input"
        value={value}
        disabled={disabled}
        required={required}
        onChange={event => onChange(event.currentTarget.value)}
      >
        {allowEmpty && <option value="">—</option>}
        {filtered.length === 0 && <option value="" disabled>{t('无匹配项')}</option>}
        {filtered.map(option => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
    </div>
  );
}
