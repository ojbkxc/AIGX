import { useTranslation } from 'react-i18next';
import { Input, Select } from '../ui';

const CATEGORY_LABELS = {
  agent: 'Agent 提供商插件',
  web: '网页提供商插件',
  scheduled_task: '定时任务插件',
  local_collector: '用量采集插件',
  other: '其他插件类型',
} as const;

type CategoryGroup = keyof typeof CATEGORY_LABELS;
export type CatalogFilter = { text: string; group: CategoryGroup | 'all' };
export const DEFAULT_CATALOG_FILTER: CatalogFilter = { text: '', group: 'all' };

function categoryGroup(value: string): CategoryGroup {
  switch (value) {
    case 'agent': case 'web': case 'scheduled_task': case 'local_collector': return value;
    default: return 'other';
  }
}

/** Display only. Never use a display category to authorize a package operation. */
export function matchesPluginCatalog(filter: CatalogFilter, category: string, fields: readonly string[]) {
  const query = filter.text.trim().toLowerCase();
  return (filter.group === 'all' || categoryGroup(category) === filter.group) &&
    (!query || fields.some(field => field.toLowerCase().includes(query)));
}

export function PluginCatalogCategory({ category }: { category: string }) {
  const { t } = useTranslation();
  return <span title={category}>{t(CATEGORY_LABELS[categoryGroup(category)])}</span>;
}

export default function PluginCatalogControls({ filter, onChange, searchLabel }: {
  filter: CatalogFilter;
  onChange: (filter: CatalogFilter) => void;
  searchLabel: string;
}) {
  const { t } = useTranslation();
  return <div className="grid gap-2 sm:grid-cols-2">
    <Input type="search" label={searchLabel} value={filter.text}
      onChange={event => onChange({ ...filter, text: event.currentTarget.value })} />
    <Select label={t('筛选插件类型')} value={filter.group}
      onChange={event => {
        const value = event.currentTarget.value;
        // Native select options are closed; unknown values fall back to showing all.
        const group = Object.prototype.hasOwnProperty.call(CATEGORY_LABELS, value) ? value as CategoryGroup : 'all';
        onChange({ ...filter, group });
      }}>
      <option value="all">{t('全部类型')}</option>
      {Object.entries(CATEGORY_LABELS).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
    </Select>
  </div>;
}
