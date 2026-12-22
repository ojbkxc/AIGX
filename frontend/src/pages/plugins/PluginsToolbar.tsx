/**
 * 工具栏（照 A2A plugins-toolbar.tsx，裁剪到 AIGX 能力）。
 *
 * 标题 +「N 个」+ 副标题、搜索、排序（6 键）、卡片/列表切换（落 localStorage）、
 * 「批量检查更新」、更多操作。**不伪造无反应按钮**：不具备的能力显式禁用 + 原因。
 */
import { useTranslation } from 'react-i18next';
import {
  LayoutGrid,
  List,
  MoreHorizontal,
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

export interface PluginsToolbarProps {
  rail: PluginRailKey;
  count: number;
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
  onMore: () => void;
}

export function PluginsToolbar({
  rail, count, query, onQuery, sort, onSort, view, onView, loading, checkingUpdates = false, magpieRefreshing,
  showSortAndView = true, hasDownloads = false, hasStars = false, hasDistinctUpdated = false,
  canBatch = false, selecting = false, onToggleSelecting, onSources, onUpload, onRefresh, onCheckUpdates, onMore,
}: PluginsToolbarProps): JSX.Element {
  const { t } = useTranslation();

  return (
    <header className="plugins-toolbar">
      <div className="plugins-toolbar-head">
        <div className="plugins-toolbar-title">
          <h2>
            {t(PLUGIN_RAIL_LABEL[rail])}
            {count > 0 && <span className="plugins-count">{t('{{count}} 个', { count })}</span>}
          </h2>
          <p className="plugins-main-hint">{t(PLUGIN_RAIL_HINT[rail])}</p>
        </div>
        <div className="plugins-toolbar-actions">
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
            onClick={onCheckUpdates}
            title={t('AIGX 更新需逐版本审批：此处只做检查，不批量安装新版本。')}
          >
            <RefreshCw size={14} aria-hidden="true" /> {t('批量检查更新')}
          </Button>
          <Button variant="outline" size="sm" onClick={onRefresh} loading={loading || magpieRefreshing}>
            {t('刷新')}
          </Button>
          <Button variant="ghost" size="sm" onClick={onMore} aria-label={t('更多操作')}>
            <MoreHorizontal size={16} aria-hidden="true" />
          </Button>
        </div>
      </div>

      <div className="plugins-toolbar-controls">
        <label className="plugins-search-wrap">
          <Search size={16} aria-hidden="true" className="plugins-search-icon" />
          <input
            type="search"
            className="plugins-search"
            placeholder={t('搜索插件、来源或版本')}
            aria-label={t('搜索插件')}
            value={query}
            onChange={(event) => onQuery(event.target.value)}
          />
        </label>

        {showSortAndView && (
          <>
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
