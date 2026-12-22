import PluginIcon from '../../../components/plugins/PluginIcon';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Badge, Button } from '../../../components/ui';
import type { PluginInstall, PluginSource } from '../../../api/pluginCenter';
import {
  collectorEntries,
  installedCollectorVersions,
  type Resource,
} from '../../../components/plugins/workspace/types';
import {
  buildCollectorRows,
  countCollectorSourceBuckets,
  filterCollectorRows,
  MANAGE_INSTALL_FILTERS,
  type CollectorRow,
  type ManageInstallFilter,
  type ManageSourceBucket,
} from './managePanes';
import { InstallBadge, ResourceStatus, Segmented } from './ManageShared';
import { useCollectorsData } from './useManageData';
import './managePanes.css';

export type CollectorsPaneProps = {
  query?: string;
  reloadToken?: number;
  onRefresh?: () => void;
  sharedSources?: Resource<PluginSource[]>;
  sharedInstalls?: Resource<PluginInstall[]>;
};

const SOURCE_LABEL: Record<ManageSourceBucket, string> = {
  all: '全部',
  official: '官方',
  community: '社区',
  custom: '自定义源',
  local: '本地',
};

const INSTALL_LABEL: Record<ManageInstallFilter, string> = {
  all: '全部',
  installed: '已安装',
  uninstalled: '未安装',
};

/**
 * 插件页「用量采集」rail（A2A plugins-collectors-pane 同构，诚实降级）。
 *
 * AIGX 没有 `/api/local-collectors` / `/api/client-collectors`：**只**列本地采集器目录条目与
 * 安装状态；「运行」「远端 scope」一律禁用并给出原因（不伪造能跑、不显示采集用量）。
 */
export default function CollectorsPane({
  query,
  reloadToken = 0,
  onRefresh,
  sharedSources,
  sharedInstalls,
}: CollectorsPaneProps): JSX.Element {
  const { t } = useTranslation();
  const [reload, setReload] = useState(0);
  const useShared = sharedSources !== undefined && sharedInstalls !== undefined;
  const fetched = useCollectorsData(reload + reloadToken, !useShared);
  const sources = useShared ? sharedSources : fetched.sources;
  const installs = useShared ? sharedInstalls : fetched.installs;
  const entries = useMemo(
    () => (useShared ? (sharedSources.kind === 'ready' ? collectorEntries(sharedSources.value) : []) : fetched.entries),
    [useShared, sharedSources, fetched.entries],
  );
  const installRows = useMemo(
    () => (useShared ? (sharedInstalls.kind === 'ready' ? installedCollectorVersions(sharedInstalls.value) : []) : fetched.installRows),
    [useShared, sharedInstalls, fetched.installRows],
  );
  const [source, setSource] = useState<ManageSourceBucket>('all');
  const [install, setInstall] = useState<ManageInstallFilter>('all');

  const allRows = useMemo(() => {
    const hasInstalls = installs.kind === 'ready';
    return buildCollectorRows(entries, installRows, hasInstalls);
  }, [entries, installRows, installs.kind]);

  const sourceCounts = useMemo(() => countCollectorSourceBuckets(allRows), [allRows]);
  const rows = useMemo(() => filterCollectorRows(allRows, { query, source, install }), [allRows, query, source, install]);
  const installedCount = allRows.filter((row) => row.installed === true).length;

  return (
    <div className="manage-pane" data-testid="collectors-pane">
      <div role="status" className="manage-notice">
        <strong>{t('采集运行不可用')}</strong>
        <p className="manage-row-meta">
          {t('AIGX 没有采集运行接口（/api/local-collectors 或 /api/client-collectors），只展示本地采集器目录条目与安装状态；无法启动采集、切换本地/远端 scope 或显示采集用量。')}
        </p>
      </div>

      <div className="manage-filters">
        <Segmented<ManageSourceBucket>
          label={t('来源')}
          value={source}
          onChange={setSource}
          options={(Object.keys(SOURCE_LABEL) as ManageSourceBucket[]).map((key) => ({
            value: key,
            label: t(SOURCE_LABEL[key]),
            count: sourceCounts[key],
          }))}
        />
        <Segmented<ManageInstallFilter>
          label={t('安装状态')}
          value={install}
          onChange={setInstall}
          options={MANAGE_INSTALL_FILTERS.map((key) => ({ value: key, label: t(INSTALL_LABEL[key]) }))}
        />
        {!onRefresh && (
          <Button variant="outline" size="sm" onClick={() => setReload((n) => n + 1)}>
            {t('刷新')}
          </Button>
        )}
      </div>

      <div className="manage-summary" aria-label={t('采集器汇总')}>
        <Badge tone="neutral">{t('采集器 {{count}}', { count: allRows.length })}</Badge>
        <Badge tone={installedCount > 0 ? 'success' : 'neutral'}>{t('已安装 {{count}}', { count: installedCount })}</Badge>
        <Badge tone="warning">{t('采集运行未提供')}</Badge>
      </div>

      <ResourceStatus label={t('插件源')} resource={sources} />
      <ResourceStatus label={t('安装记录')} resource={installs} />

      <section className="manage-section" aria-label={t('本地采集器目录')}>
        <h3>{t('本地采集器目录')}</h3>
        {sources.kind === 'ready' && (rows.length === 0 ? (
          <p className="manage-empty">{t('当前筛选下没有本地采集器目录条目。')}</p>
        ) : (
          <ul className="manage-list">
            {rows.map((row) => (
              <CollectorRowItem key={row.key} row={row} />
            ))}
          </ul>
        ))}
        <p className="manage-hint">
          {t('以上只是目录条目与安装配置记录，不代表采集器已运行或产生用量。')}{' '}
          <Link to="/plugin-installations">{t('前往安装管理')}</Link>
        </p>
      </section>
    </div>
  );
}

function CollectorRowItem({ row }: { row: CollectorRow }): JSX.Element {
  const { t } = useTranslation();
  return (
    <li className="manage-row">
      <div className="manage-row-head">
        <PluginIcon pluginId={row.id} label={row.name} family="local_collector" size={22} />
        <strong>{row.name}</strong>
        <code>{row.id}</code>
        <InstallBadge installed={row.installed} />
        {row.active && <Badge tone="info">{t('已启用（配置）')}</Badge>}
        <Badge tone="neutral">{t('本地')}</Badge>
      </div>
      <p className="manage-row-meta">
        {t('来源')}：{row.sourceIds.join('、') || '—'}
        {' · '}{t('声明版本')}：{row.versions.length ? row.versions.join(', ') : '—'}
      </p>
      <div className="manage-row-actions">
        <Button
          variant="outline"
          size="sm"
          disabled
          title={t('AIGX 没有采集运行接口，无法启动采集')}
        >
          {t('运行采集')}
        </Button>
        <span className="manage-hint">{t('不可用：无采集运行接口')}</span>
      </div>
    </li>
  );
}
