/**
 * 工具栏（对齐 A2A plugins-toolbar.tsx）。
 *
 * 全部 rail 均展示真实计数、排序、视图切换与批量管理；
 * 「更多操作」升级为 A2A PluginPageTools 上下文下拉菜单；保留全部既有契约文案。
 */
import { useTranslation } from 'react-i18next';
import {
  LayoutGrid,
  List,
  RefreshCw,
  Search,
  SlidersHorizontal,
} from 'lucide-react';
import { Button } from '../../components/ui';
import {
  PLUGIN_RAIL_HINT,
  PLUGIN_RAIL_LABEL,
  PLUGIN_SORT_KEYS,
  PLUGIN_SORT_LABEL,
  type PluginRailKey,
  type PluginSortKey,
  type PluginViewMode,
} from './docs';
import { PluginPageTools } from './PluginPageTools';

export interface PluginsToolbarProps {
  rail: PluginRailKey;
  count: number | null;
  updatableCount?: number;
  query: string;
  onQuery: (value: string) => void;
  sort: PluginSortKey;
  onSort: (value: PluginSortKey) => void;
  view: PluginViewMode;
  onView: (value: PluginViewMode) => void;
  loading: boolean;
  checkingUpdates?: boolean;
  magpieRefreshing: boolean;
  showSortAndView?: boolean;
  showSort?: boolean;
  hasDownloads?: boolean;
  hasStars?: boolean;
  hasDistinctUpdated?: boolean;
  canBatch?: boolean;
  selecting?: boolean;
  onToggleSelecting?: () => void;
  onSources: () => void;
  onUpload?: () => void;
  onRefresh: () => void;
  onCheckUpdates: () => void;
  onUpdateAll?: () => void;
  updateDisabled?: boolean;
  onOpenSettings?: () => void;
  onOpenDiagnostics?: () => void;
  onOpenMissing?: () => void;
  onTaskCreate?: () => void;
  onOpenCollectorSync?: () => void;
  onMore?: () => void;
}

export function PluginsToolbar({
  rail,
  count,
  updatableCount = 0,
  query,
  onQuery,
  sort,
  onSort,
  view,
  onView,
  loading,
  checkingUpdates = false,
  magpieRefreshing,
  showSortAndView = true,
  showSort = true,
  hasDownloads = false,
  hasStars = false,
  hasDistinctUpdated = false,
  canBatch = false,
  selecting = false,
  onToggleSelecting,
  onSources,
  onUpload,
  onRefresh,
  onCheckUpdates,
  onUpdateAll,
  updateDisabled,
  onOpenSettings,
  onOpenDiagnostics,
  onOpenMissing,
  onTaskCreate,
  onOpenCollectorSync,
  onMore,
}: PluginsToolbarProps): JSX.Element {
  const { t } = useTranslation();

  const searchPlaceholder = rail === 'scheduled'
    ? t('搜索任务插件')
    : rail === 'collectors'
      ? t('搜索采集器')
      : t('搜索插件、来源或版本');

  return (
    <header className="plugins-toolbar">
      <div className="plugins-toolbar-head">
        <div className="plugins-toolbar-title">
          <h2>
            {t(PLUGIN_RAIL_LABEL[rail])}
            {count !== null && <span className="plugins-count">{t('{{count}} 个', { count })}</span>}
          </h2>
          <p className="plugins-main-hint">{t(PLUGIN_RAIL_HINT[rail])}</p>
        </div>
        <div className="plugins-toolbar-actions">
          {updatableCount > 0 && onUpdateAll && (
            <Button variant="primary" size="sm" disabled={updateDisabled} onClick={onUpdateAll}>
              {t('全部更新')} ({updatableCount})
            </Button>
          )}
          {canBatch && onToggleSelecting && (
            <Button variant={selecting ? 'secondary' : 'outline'} size="sm" onClick={onToggleSelecting}>
              {selecting ? t('退出批量管理') : t('批量管理')}
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={onSources}>
            {t('插件源')}
          </Button>
          {onUpload && (
            <Button variant="outline" size="sm" onClick={onUpload}>
              {t('本地包 / 导入')}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            loading={checkingUpdates}
            disabled={loading}
            onClick={onCheckUpdates}
            title={t('AIGX 更新需逐版本审批：此处只做检查，不批量安装新版本。')}
          >
            <RefreshCw size={14} aria-hidden="true" /> {t('批量检查更新')}
          </Button>
          <Button className="plugins-refresh-action" variant="outline" size="sm" onClick={onRefresh} loading={loading || magpieRefreshing}>
            {t('刷新')}
          </Button>
          <PluginPageTools
            checking={checkingUpdates}
            disabled={loading}
            onRefresh={onRefresh}
            onCheckUpdates={onCheckUpdates}
            onOpenSettings={onOpenSettings ?? onSources}
            onOpenInstall={onUpload ?? onSources}
            onOpenDiagnostics={onOpenDiagnostics ?? onMore ?? onSources}
            onOpenMissing={onOpenMissing}
            onTaskCreate={rail === 'scheduled' ? onTaskCreate : undefined}
            onOpenCollectorSync={rail === 'collectors' ? onOpenCollectorSync : undefined}
          />
        </div>
      </div>

      <div className="plugins-toolbar-controls">
        <label className="plugins-search-wrap">
          <Search size={16} aria-hidden="true" className="plugins-search-icon" />
          <input
            type="search"
            className="plugins-search"
            placeholder={searchPlaceholder}
            aria-label={t('搜索插件')}
            value={query}
            onChange={(event) => onQuery(event.target.value)}
          />
        </label>

        {showSortAndView && (
          <>
            {showSort && (
              <label className="plugins-sort">
                <SlidersHorizontal size={14} aria-hidden="true" />
                <select
                  aria-label={t('插件排序')}
                  value={sort}
                  onChange={(event) => onSort(event.target.value as PluginSortKey)}
                >
                  {PLUGIN_SORT_KEYS.map((key) => (
                    <option
                      key={key}
                      value={key}
                      disabled={
                        (key === 'downloads' && !hasDownloads)
                        || (key === 'stars' && !hasStars)
                        || (key === 'updated' && !hasDistinctUpdated)
                      }
                    >
                      {t(PLUGIN_SORT_LABEL[key])}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <div role="group" aria-label={t('显示方式')} className="plugins-view-toggle">
              <button
                type="button"
                aria-pressed={view === 'cards'}
                aria-label={t('卡片视图')}
                className="plugins-view-btn"
                onClick={() => onView('cards')}
              >
                <LayoutGrid size={16} aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-pressed={view === 'list'}
                aria-label={t('列表视图')}
                className="plugins-view-btn"
                onClick={() => onView('list')}
              >
                <List size={16} aria-hidden="true" />
              </button>
            </div>
          </>
        )}
      </div>
    </header>
  );
}
