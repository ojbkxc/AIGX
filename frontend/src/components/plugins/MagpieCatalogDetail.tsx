import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { MagpieCatalog, MagpieCatalogEntry, MagpieCatalogTier } from '../../api/magpieCatalog';
import { Badge, Button } from '../ui';
import PluginIcon from './PluginIcon';

const TIER_LABELS: Record<MagpieCatalogTier, string> = {
  official: 'Magpie 官方',
  recommended: 'Magpie 推荐',
  community: 'Magpie 社区',
};

export function magpieBlockedReason(t: TFunction, catalog: MagpieCatalog, entry: MagpieCatalogEntry): string {
  if (!catalog.runtime.available) {
    if (catalog.runtime.reason === 'magpie_script_host_unavailable'
      || catalog.runtime.reason === 'script_host_unavailable') {
      return t('AIGX 当前未启用 Magpie 脚本宿主，目录可浏览/筛选，安装运行待宿主接入。');
    }
    if (catalog.runtime.reason) {
      return t('当前部署未启用 Magpie 插件运行能力（{{reason}}）。', { reason: catalog.runtime.reason });
    }
    if (catalog.runtime.message) return catalog.runtime.message;
    return t('当前部署未启用 Magpie 插件运行能力。');
  }
  if (entry.blocked_reason === 'script_host_unavailable') {
    return t('AIGX 当前未启用 Magpie 脚本宿主，目录可浏览/筛选，安装运行待宿主接入。');
  }
  if (!entry.installable) {
    return entry.unavailable_reason
      ? t('此插件当前不可安装：{{reason}}', { reason: entry.unavailable_reason })
      : t('此插件当前不可安装。');
  }
  if (!entry.aigx_install_supported) {
    return t('AIGX 尚未接入 Magpie 插件安装接口，无法从此页面安装或运行。');
  }
  return t('此页面只展示目录；安装与运行需等待 AIGX 接入 Magpie 运行宿主。');
}

function safeRepositoryUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

export default function MagpieCatalogDetail({
  entry, catalog, refreshing, refreshError, onRefresh,
}: {
  entry: MagpieCatalogEntry;
  catalog: MagpieCatalog;
  refreshing: boolean;
  refreshError?: number;
  onRefresh: () => void;
}): JSX.Element {
  const { t, i18n } = useTranslation();
  const english = !!i18n?.language?.startsWith('en');
  const summary = english ? (entry.summary?.en ?? entry.summary?.zh) : (entry.summary?.zh ?? entry.summary?.en);
  const repositoryUrl = safeRepositoryUrl(entry.repository_url);
  const fetchedDate = typeof catalog.fetched_at_utc_ms === 'number' && catalog.fetched_at_utc_ms > 0 ? new Date(catalog.fetched_at_utc_ms) : undefined;
  const fetchedAt = fetchedDate && Number.isFinite(fetchedDate.getTime()) ? fetchedDate.toISOString() : undefined;
  const reason = magpieBlockedReason(t, catalog, entry);
  const reasonId = `magpie-install-reason-${entry.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  const numberText = (value: number | null): string => (
    typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString(i18n?.language) : '—'
  );
  return (
    <div className="space-y-3" aria-label={t('喜鹊插件详情')} data-testid={`magpie-detail-${entry.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <PluginIcon pluginId={entry.id} label={entry.label || entry.name} family={entry.kind} size={28} />
        <strong>{entry.label || entry.name}</strong>
        <code>{entry.name}</code>
        {entry.version && <Badge tone="neutral">v{entry.version}</Badge>}
        <Badge tone={entry.tier === 'community' ? 'neutral' : 'info'}>{t(TIER_LABELS[entry.tier])}</Badge>
        <Badge tone="neutral">{t('pluginGallery.unknownInstall', '安装状态未确认')}</Badge>
      </div>
      {summary && <p>{summary}</p>}
      <dl className="grid gap-1 text-sm sm:grid-cols-2">
        <div><dt className="form-hint">{t('插件标识')}</dt><dd><code>{entry.id}</code></dd></div>
        <div><dt className="form-hint">{t('版本')}</dt><dd>{entry.version ?? '—'}</dd></div>
        <div><dt className="form-hint">{t('提供商')}</dt><dd>{entry.providers.length ? entry.providers.join(', ') : '—'}</dd></div>
        <div><dt className="form-hint">{t('发布来源')}</dt><dd>{(entry.publisher ?? entry.source) || '—'}</dd></div>
        <div><dt className="form-hint">{t('Magpie 目录来源')}</dt><dd><code>{catalog.source || '—'}</code></dd></div>
        <div><dt className="form-hint">{t('目录快照时间（UTC）')}</dt><dd>{fetchedAt ? <time dateTime={fetchedAt}>{fetchedAt}</time> : '—'}</dd></div>
        <div><dt className="form-hint">{t('Star 数')}</dt><dd>{numberText(entry.stars)}</dd></div>
        <div><dt className="form-hint">{t('下载量')}</dt><dd>{numberText(entry.downloads)}</dd></div>
        <div><dt className="form-hint">{t('包类型')}</dt><dd>{entry.kind ?? '—'}</dd></div>
        <div><dt className="form-hint">{t('可安装')}</dt><dd>{entry.installable ? t('目录声明可安装（不代表已安装）') : t('不可安装')}</dd></div>
      </dl>
      {entry.repository && (
        <p className="form-hint">
          {t('代码仓库')}：{repositoryUrl
            ? <a href={repositoryUrl} target="_blank" rel="noreferrer noopener">{entry.repository}</a>
            : <code>{entry.repository}</code>}
        </p>
      )}
      <div role="status" className="space-y-1">
        <p id={reasonId}>{reason}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled aria-describedby={reasonId} title={reason}>{t('安装并运行')}</Button>
          <Button variant="outline" size="sm" loading={refreshing} disabled={refreshing} onClick={onRefresh}>
            {t('刷新喜鹊目录')}
          </Button>
          {catalog.refreshing && <span role="status">{t('正在拉取喜鹊目录…')}</span>}
        </div>
        <p className="form-hint">{t('目录声明与安装/运行能力分开；未启用脚本宿主时不显示虚假的安装成功。')}</p>
      </div>
      {refreshError !== undefined && (
        <p role="alert">
          {refreshError > 0
            ? t('刷新喜鹊目录失败（HTTP {{status}}）。', { status: refreshError })
            : t('刷新喜鹊目录失败，已保留现有快照。')}
        </p>
      )}
    </div>
  );
}
