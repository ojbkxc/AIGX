import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Boxes, Clock, Download, Gauge, PackageCheck, RefreshCw } from 'lucide-react';
import { PLUGIN_PAGES } from '../../lib/pluginStatus';
import './PluginRail.css';

export const pluginSections = [
  ['installed', '已安装插件', '?view=installed', PackageCheck],
  ['updatable', '可更新插件', '?view=updatable', RefreshCw],
  ['error', '启动异常', '?view=error', AlertTriangle],
  ['providers', '提供商插件', '', Boxes],
  ['scheduled', '定时任务插件', '?kind=scheduled_task', Clock],
  ['collectors', '用量采集插件', '?kind=local_collector', Gauge],
  ['sources', '安装与来源', '?view=sources', Download],
] as const;

export type PluginSection = typeof pluginSections[number][0];

export function pluginSection(params: URLSearchParams): PluginSection {
  if (params.get('kind') === 'scheduled_task') return 'scheduled';
  if (params.get('kind') === 'local_collector') return 'collectors';
  if (params.has('entry') || params.has('source') || params.has('ecosystem')) return 'providers';
  const view = params.get('view');
  return view === 'installed' || view === 'updatable' || view === 'error' || view === 'sources' ? view : 'providers';
}

export default function PluginRail({ active, counts, busy }: {
  active?: PluginSection;
  counts?: Partial<Record<PluginSection, number>>;
  busy?: boolean;
}) {
  const { t } = useTranslation();
  return <nav className="plugin-rail" aria-label={t('插件分类')}>
    {pluginSections.map(([key, label, query, Icon]) => (
      <Link key={key} to={PLUGIN_PAGES.center + query} aria-current={active === key ? 'page' : undefined}
        aria-disabled={busy || undefined} onClick={event => { if (busy) event.preventDefault(); }}>
        <Icon size={16} aria-hidden />
        {t(label)}
        {counts?.[key] !== undefined && <span aria-hidden>{counts[key]}</span>}
      </Link>
    ))}
  </nav>;
}
