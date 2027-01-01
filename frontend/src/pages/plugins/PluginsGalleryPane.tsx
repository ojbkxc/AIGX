/**
 * 画廊右侧内容区（对齐 A2A plugins-gallery-pane.tsx）。
 * - installed / updatable：按「提供商 / 定时任务 / 用量采集」分组标题聚合显示
 * - error：不渲染概览类型筛选条，直接列出异常项
 * - providers：多维生态/分级/状态筛选
 * - scheduled / collectors：透传 view / sort / selecting / onCreatePlugin / onOpenSources
 */
import { useTranslation } from 'react-i18next';
import type { TaskPluginsPayload } from '../../api/taskPlugins';
import type { PaneResults } from './panes/managePanes';
import type { ScheduledStoreProps } from './panes/ScheduledPane';
import type { ComponentType } from 'react';
import { EmptyState, Button } from '../../components/ui';
import type { PluginRailKey, PluginSortKey, PluginViewMode } from './docs';
import type { PluginRow, PluginEcosystem, PluginTier } from './mappers';
import type { PluginInstall, PluginSource } from '../../api/pluginCenter';
import type { Resource } from './resourceTypes';
import { CollectorsScopeNotice, OverviewFilterBar, ProvidersFilterBar } from './PluginsFilterBar';
import { PluginCards, PluginRows } from './PluginsCards';
import type { OverviewType, ProvidersFilter } from './PluginsPage';
import type { PluginNotesValue } from './PluginNotesDialog';

type PaneProps = ScheduledStoreProps & {
  query?: string;
  view?: PluginViewMode;
  sort?: PluginSortKey;
  selecting?: boolean;
  selectedIds?: ReadonlySet<string>;
  onToggleSelect?: (entryId: string, checked: boolean) => void;
  reloadToken?: number;
  onRefresh?: () => void;
  onClearQuery?: () => void;
  onOpenSources?: () => void;
  onCreatePlugin?: () => void;
  collectorCatalog?: readonly PluginRow[];
  directoryOpen?: boolean;
  onDirectoryChange?: (open: boolean) => void;
  sharedSources?: Resource<PluginSource[]>;
  sharedInstalls?: Resource<PluginInstall[]>;
};
export type DelegatedPane = ComponentType<PaneProps> | null;

export interface PluginsGalleryPaneProps {
  rail: PluginRailKey;
  visible: readonly PluginRow[];
  query?: string;
  sort?: PluginSortKey;
  reloadToken?: number;
  onRefresh?: () => void;
  sharedTasks?: Resource<TaskPluginsPayload>;
  scheduledRows?: readonly PluginRow[];
  onOpenSources?: () => void;
  onCreatePlugin?: () => void;
  onPaneResults?: (results: PaneResults) => void;
  onBrowseProviders?: () => void;
  onCheckUpdates?: () => void;
  collectorCatalog?: readonly PluginRow[];
  directoryOpen?: boolean;
  onDirectoryChange?: (open: boolean) => void;
  sharedSources?: Resource<PluginSource[]>;
  sharedInstalls?: Resource<PluginInstall[]>;
  overviewType: OverviewType;
  onOverviewType: (v: OverviewType) => void;
  overviewCounts: { all: number; provider: number; scheduled: number; collector: number };
  filter: ProvidersFilter;
  onFilter: (next: ProvidersFilter) => void;
  ecoCounts: Record<PluginEcosystem | 'all', number>;
  tierCounts: Record<PluginTier | 'all', number>;
  hasMagpie: boolean;
  view: PluginViewMode;
  selecting?: boolean;
  selectedIds?: ReadonlySet<string>;
  onToggleSelect?: (entryId: string, checked: boolean) => void;
  actionBusyId?: string | null;
  onToggleEnable?: (row: PluginRow, nextEnabled: boolean) => void;
  scheduledPane?: DelegatedPane;
  collectorsPane?: DelegatedPane;
  onOpenDetail: (row: PluginRow) => void;
  onOpenNotes?: (notes: PluginNotesValue) => void;
  isFiltered?: boolean;
  onResetFilters?: () => void;
  onClearQuery?: () => void;
  resetKey?: string;
}

function UnavailablePane({ label, hint }: { label: string; hint: string }): JSX.Element {
  return <EmptyState variant="guide" title={label} hint={hint} />;
}

export function PluginsGalleryPane(props: PluginsGalleryPaneProps): JSX.Element {
  const { t } = useTranslation();
  const {
    rail, visible, query, sort, reloadToken, onRefresh,
    onOpenSources, onCreatePlugin,
    onBrowseProviders, onCheckUpdates,
    sharedSources, sharedInstalls,
    overviewType, onOverviewType, overviewCounts, filter, onFilter,
    ecoCounts, tierCounts, hasMagpie, view, selecting, selectedIds, onToggleSelect, actionBusyId, onToggleEnable,
    scheduledPane: ScheduledPane, collectorsPane: CollectorsPane,
    onOpenDetail, onOpenNotes,
    isFiltered = false,
    onResetFilters,
    onClearQuery,
    resetKey,
  } = props;

  const renderList = (rows: readonly PluginRow[], sectionKey?: string) => (
    view === 'cards' ? (
      <PluginCards
        rows={rows}
        sort={sort}
        selecting={selecting}
        selectedIds={selectedIds}
        onToggleSelect={onToggleSelect}
        actionBusyId={actionBusyId}
        onToggleEnable={onToggleEnable}
        onOpenDetail={onOpenDetail}
        onOpenNotes={onOpenNotes}
        resetKey={sectionKey ? `${resetKey ?? ''}:${sectionKey}` : resetKey}
      />
    ) : (
      <PluginRows
        rows={rows}
        sort={sort}
        selecting={selecting}
        selectedIds={selectedIds}
        onToggleSelect={onToggleSelect}
        actionBusyId={actionBusyId}
        onToggleEnable={onToggleEnable}
        onOpenDetail={onOpenDetail}
        onOpenNotes={onOpenNotes}
        resetKey={sectionKey ? `${resetKey ?? ''}:${sectionKey}` : resetKey}
      />
    )
  );

  if (rail === 'scheduled') {
    return ScheduledPane
      ? (
        <ScheduledPane
          query={query}
          view={view}
          sort={sort}
          selecting={selecting}
          selectedIds={selectedIds}
          onToggleSelect={onToggleSelect}
          reloadToken={reloadToken}
          onRefresh={onRefresh}
          onClearQuery={onClearQuery}
          onPaneResults={props.onPaneResults}
          sharedTasks={props.sharedTasks}
          scheduledRows={props.scheduledRows}
          onOpenNotes={onOpenNotes}
          visibleTasks={visible}
          renderStore={(items) => renderList(items, 'scheduled')}
          onOpenDetail={onOpenDetail}
          onOpenSources={onOpenSources}
          onCreatePlugin={onCreatePlugin}
        />
      )
      : <UnavailablePane label={t('定时任务')} hint={t('当前页面未挂载定时任务视图；请在插件工作区的「定时任务」入口打开。')} />;
  }
  if (rail === 'collectors') {
    return CollectorsPane
      ? (
        <>
          <CollectorsScopeNotice />
          <CollectorsPane
            query={query}
            view={view}
            sort={sort}
            selecting={selecting}
            selectedIds={selectedIds}
            onToggleSelect={onToggleSelect}
            reloadToken={reloadToken}
            onRefresh={onRefresh}
            onClearQuery={onClearQuery}
            onOpenSources={onOpenSources}
            onPaneResults={props.onPaneResults}
            collectorCatalog={props.collectorCatalog}
            onOpenNotes={onOpenNotes}
            directoryOpen={props.directoryOpen}
            onDirectoryChange={props.onDirectoryChange}
            sharedSources={sharedSources}
            sharedInstalls={sharedInstalls}
          />
        </>
      )
      : (
        <>
          <CollectorsScopeNotice />
          <UnavailablePane label={t('用量采集')} hint={t('当前页面未挂载用量采集视图；请在插件工作区的「用量采集」入口打开。')} />
        </>
      );
  }

  const groupedOverview = (rail === 'installed' || rail === 'updatable') && overviewType === 'all' && visible.length > 0;
  const providerRows = groupedOverview ? visible.filter((r) => r.family === 'agent' || r.family === 'web' || r.family === 'provider') : [];
  const scheduledRows = groupedOverview ? visible.filter((r) => r.family === 'scheduled_task') : [];
  const collectorRows = groupedOverview ? visible.filter((r) => r.family === 'local_collector') : [];
  const hasMultipleGroups = [providerRows, scheduledRows, collectorRows].filter((g) => g.length > 0).length > 1;

  return (
    <div className="plugins-gallery">
      {rail === 'providers' ? (
        <ProvidersFilterBar
          filter={filter}
          onChange={onFilter}
          ecoCounts={ecoCounts}
          tierCounts={tierCounts}
          hasMagpie={hasMagpie}
          onManageSources={onOpenSources}
        />
      ) : rail === 'error' ? null : (
        <OverviewFilterBar value={overviewType} onChange={onOverviewType} counts={overviewCounts} />
      )}

      {visible.length === 0 ? (
        <div className="plugins-empty" role="status">
          <p>
            {isFiltered
              ? t('没有匹配当前筛选条件的插件。')
              : rail === 'installed'
                ? t('暂未安装任何插件，可前往提供商目录浏览安装。')
                : rail === 'updatable'
                  ? t('当前没有待更新的插件。')
                  : t('当前分类下没有插件。')}
          </p>
          <div className="plugins-badges">
            {isFiltered && onResetFilters && (
              <Button variant="outline" size="sm" onClick={onResetFilters}>
                {t('重置筛选')}
              </Button>
            )}
            {!isFiltered && rail === 'installed' && onBrowseProviders && (
              <Button variant="primary" size="sm" onClick={onBrowseProviders}>
                {t('浏览提供商插件')}
              </Button>
            )}
            {!isFiltered && rail === 'updatable' && onCheckUpdates && (
              <Button variant="outline" size="sm" onClick={onCheckUpdates}>
                {t('检查更新')}
              </Button>
            )}
          </div>
        </div>
      ) : groupedOverview && hasMultipleGroups ? (
        <div className="plugins-overview-groups">
          {providerRows.length > 0 && (
            <section className="plugins-group-section" aria-label={t('提供商插件')}>
              <h3 className="plugins-group-heading">{t('提供商插件')} <span className="plugins-count">{providerRows.length}</span></h3>
              {renderList(providerRows, 'providers')}
            </section>
          )}
          {scheduledRows.length > 0 && (
            <section className="plugins-group-section" aria-label={t('定时任务')}>
              <h3 className="plugins-group-heading">{t('定时任务')} <span className="plugins-count">{scheduledRows.length}</span></h3>
              {renderList(scheduledRows, 'scheduled')}
            </section>
          )}
          {collectorRows.length > 0 && (
            <section className="plugins-group-section" aria-label={t('用量采集')}>
              <h3 className="plugins-group-heading">{t('用量采集')} <span className="plugins-count">{collectorRows.length}</span></h3>
              {renderList(collectorRows, 'collectors')}
            </section>
          )}
        </div>
      ) : (
        renderList(visible)
      )}
    </div>
  );
}
