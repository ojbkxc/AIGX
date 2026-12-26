import { useTranslation } from 'react-i18next';
import PluginIcon from '../../components/plugins/PluginIcon';
import type { ProviderGroup } from './types';

/**
 * 签到中心的 provider 分类栏（左栏）。
 * 计数口径与 A2A checkin-provider-rail 一致：每家后面是 `已完成 / 总数`，
 * 未完成的用警示色；无账号的提供商收进「暂无账号」折叠组。
 */
export function ProviderRail({ groups, total, selected, onSelect }: {
  groups: ProviderGroup[];
  total: { done: number; all: number; registryCount?: number };
  selected: string;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();
  const active = groups.filter(group => group.totalCount > 0 || !!group.registryCount);
  const empty = groups.filter(group => group.totalCount === 0 && !group.registryCount);
  return <aside className="ck-provider-rail">
    <div className="ck-provider-rail-head">
      <h2>{t('提供商')}</h2>
      <span>{t('{{n}} 家', { n: groups.length })}</span>
    </div>
    <ul className="ck-provider-nav">
      <li>
        <button type="button" className="ck-provider-item" aria-pressed={selected === ''} onClick={() => onSelect('')}>
          <span className="ck-provider-name">{t('全部提供商')}</span>
          {total.registryCount !== undefined && <small>{t('插件账号')} {total.registryCount}</small>}
          <Count done={total.done} total={total.all} />
        </button>
      </li>
      {active.map(group => <li key={group.id}>
        <button type="button" className="ck-provider-item" aria-pressed={selected === group.id}
          onClick={() => onSelect(group.id)}>
          <PluginIcon pluginId={group.id} label={group.label} size={16} />
          <span className="ck-provider-name" title={group.label}>{group.label}</span>
          {group.registryCount !== undefined && <small>{t('插件账号')} {group.registryCount}</small>}
          <Count done={group.doneCount} total={group.totalCount} />
        </button>
      </li>)}
    </ul>
    {empty.length > 0 && <details className="ck-provider-empty">
      <summary>{t('暂无账号')}（{empty.length}）</summary>
      <ul className="ck-provider-nav">
        {empty.map(group => <li key={group.id}>
          <button type="button" className="ck-provider-item" aria-pressed={selected === group.id}
            onClick={() => onSelect(group.id)}>
            <PluginIcon pluginId={group.id} label={group.label} size={16} />
            <span className="ck-provider-name">{group.label}</span>
            <Count done={group.doneCount} total={group.totalCount} />
          </button>
        </li>)}
      </ul>
    </details>}
    {empty.length === 0 && <p className="ck-provider-note">{t('只列当前有账号的提供商。')}</p>}
  </aside>;
}

function Count({ done, total }: { done: number; total: number }) {
  return <span className={`ck-provider-count${done < total ? ' pending' : ''}`}>{done}/{total}</span>;
}
