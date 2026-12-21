import { useTranslation } from 'react-i18next';

export type ProviderGroup = { pluginId: string; count: number };

/** Left rail grouping upstream check-in accounts by plugin, mirroring A2A checkin-provider-rail.tsx. */
export function ProviderRail({ groups, total, active, onSelect }: {
  groups: readonly ProviderGroup[];
  total: number;
  active: string;
  onSelect: (pluginId: string) => void;
}) {
  const { t } = useTranslation();
  return <nav className="checkin-rail" aria-label={t('按插件筛选')}>
    <ul>
      <li>
        <button type="button" className="checkin-rail-item" aria-pressed={active === 'all'} onClick={() => onSelect('all')}>
          <span className="checkin-rail-name">{t('全部插件')}</span>
          <span className="checkin-rail-count">{total}</span>
        </button>
      </li>
      {groups.map(group => <li key={group.pluginId}>
        <button type="button" className="checkin-rail-item" aria-pressed={active === group.pluginId}
          onClick={() => onSelect(group.pluginId)}>
          <span className="checkin-rail-name" title={group.pluginId}>{group.pluginId}</span>
          <span className="checkin-rail-count">{group.count}</span>
        </button>
      </li>)}
    </ul>
  </nav>;
}
