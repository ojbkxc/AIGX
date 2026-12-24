import { useState } from 'react';
import { useTranslation } from 'react-i18next';

export const namedGroup = (name: string) => 'named:' + name;
export const ungrouped = 'ungrouped';
export const inAccountGroup = (group: string | null | undefined, choice: string) =>
  !choice || (choice === ungrouped ? !group?.trim() : choice === namedGroup(group?.trim() ?? ''));

export function AccountGroupFacet({ names, rows, value, onChange }: {
  names: readonly string[]; rows: readonly { group?: string | null }[];
  value: string; onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const counts = new Map<string, number>();
  for (const row of rows) {
    const name = row.group?.trim();
    const key = name ? namedGroup(name) : ungrouped;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const options = [{ key: ungrouped, label: t('未分组') },
    ...names.map(name => ({ key: namedGroup(name), label: name === t('未分组') ? t('自定义分组：{{name}}', { name }) : name }))];
  if (value.startsWith('named:') && !options.some(o => o.key === value)) {
    options.push({ key: value, label: value.slice(6) });
  }
  const needle = query.trim().toLocaleLowerCase();
  return <div className="pa-group-facet">
    <input type="search" className="pa-input" aria-label={t('搜索账号分组')} placeholder={t('搜索账号分组')}
      value={query} onChange={event => setQuery(event.target.value)} />
    <select className="pa-input pa-group-filter" aria-label={t('按分组筛选')}
      value={value} onChange={event => { onChange(event.target.value); setQuery(''); }}>
      <option value="">{t('全部分组')} ({rows.length})</option>
      {options.filter(o => o.key === value || o.label.toLocaleLowerCase().includes(needle))
        .map(o => <option key={o.key} value={o.key}>{o.label} ({counts.get(o.key) ?? 0})</option>)}
    </select>
  </div>;
}
