/**
 * 画廊右侧内容区（照 A2A plugins-gallery-pane.tsx）。
 *
 * 按 rail 渲染：
 *  - installed / updatable / providers → 筛选条 + 卡片 / 列表；
 *  - scheduled / collectors → 交给 #4 的 pane（`panes/ScheduledPane` / `panes/CollectorsPane`，
 *    契约 `{ query?: string }`）；本文件提供 lazy 容器，#4 未落地时给只读说明，不伪造列表与计数。
 */
import { useTranslation } from 'react-i18next';
import type { ComponentType } from 'react';
import { EmptyState, Button } from '../../components/ui';
import type { PluginRailKey } from './docs';
import type { PluginRow, PluginEcosystem, PluginTier } from './mappers';
import type { PluginInstall, PluginSource } from '../../api/pluginCenter';
import type { Resource } from './resourceTypes';
import { CollectorsScopeNotice, OverviewFilterBar, ProvidersFilterBar } from './PluginsFilterBar';
import { PluginCards, PluginRows } from './PluginsCards';
import type { OverviewType, ProvidersFilter } from './PluginsPage';

type PaneProps = {
  query?: string;
  reloadToken?: number;
  onRefresh?: () => void;
  onClearQuery?: () => void;
  onCountChange?: (count: number | null) => void;
  onUpdatableCountChange?: (count: number | null) => void;
  sharedSources?: Resource<PluginSource[]>;
  sharedInstalls?: Resource<PluginInstall[]>;
};
export type DelegatedPane = ComponentType<PaneProps> | null;

export interface PluginsGalleryPaneProps {
  rail: PluginRailKey;
  visible: readonly PluginRow[];
  /** 工具栏搜索关键字：透传给 #4 的定时任务 / 用量采集 pane（空/缺省 = 不过滤）。 */
  query?: string;
  reloadToken?: number;
  onRefresh?: () => void;
  onScheduledCountChange?: (count: number | null) => void;
  onScheduledUpdatableChange?: (count: number | null) => void;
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
  view: 'cards' | 'list';
  selecting?: boolean;
  selectedIds?: ReadonlySet<string>;
  onToggleSelect?: (entryId: string, checked: boolean) => void;
  actionBusyId?: string | null;
  onToggleEnable?: (row: PluginRow, nextEnabled: boolean) => void;
  /** #4 注入的 pane（未就绪为 null）。 */
  scheduledPane?: DelegatedPane;
  collectorsPane?: DelegatedPane;
  onOpenDetail: (row: PluginRow) => void;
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
    rail, visible, query, reloadToken, onRefresh, onScheduledCountChange, onScheduledUpdatableChange, sharedSources, sharedInstalls,
    overviewType, onOverviewType, overviewCounts, filter, onFilter,
    ecoCounts, tierCounts, hasMagpie, view, selecting, selectedIds, onToggleSelect, actionBusyId, onToggleEnable,
    scheduledPane: ScheduledPane, collectorsPane: CollectorsPane,
    onOpenDetail,
    isFiltered = false,
    onResetFilters,
    onClearQuery,
    resetKey,
  } = props;

  if (rail === 'scheduled') {
    return ScheduledPane
      ? (
        <ScheduledPane
          query={query}
          reloadToken={reloadToken}
          onRefresh={onRefresh}
          onClearQuery={onClearQuery}
          onCountChange={onScheduledCountChange}
          onUpdatableCountChange={onScheduledUpdatableChange}
        />
      )
      : <UnavailablePane label={t('定时任务')} hint={t('该分类的真实视图随插件集成任务接入；本页不展示占位假数据。')} />;
  }
  if (rail === 'collectors') {
    return CollectorsPane
      ? <CollectorsPane query={query} reloadToken={reloadToken} onRefresh={onRefresh} onClearQuery={onClearQuery} sharedSources={sharedSources} sharedInstalls={sharedInstalls} />
      : (
        <>
          <CollectorsScopeNotice />
          <UnavailablePane label={t('用量采集')} hint={t('采集器目录与安装记录随插件集成任务接入；AIGX 无采集运行接口。')} />
        </>
      );
  }

  return (
    <div className="plugins-gallery">
      {rail === 'providers' ? (
        <ProvidersFilterBar
          filter={filter}
          onChange={onFilter}
          ecoCounts={ecoCounts}
          tierCounts={tierCounts}
          hasMagpie={hasMagpie}
        />
      ) : (
        <OverviewFilterBar value={overviewType} onChange={onOverviewType} counts={overviewCounts} />
      )}

      {visible.length === 0 ? (
        <div className="plugins-empty" role="status">
          <p>{isFiltered ? t('没有匹配当前筛选条件的插件。') : t('当前分类下没有插件。')}</p>
          {isFiltered && onResetFilters && (
            <Button variant="outline" size="sm" onClick={onResetFilters}>
              {t('重置筛选')}
            </Button>
          )}
        </div>
      ) : view === 'cards' ? (
        <PluginCards
          rows={visible}
          selecting={selecting}
          selectedIds={selectedIds}
          onToggleSelect={onToggleSelect}
          actionBusyId={actionBusyId}
          onToggleEnable={onToggleEnable}
          onOpenDetail={onOpenDetail}
          resetKey={resetKey}
        />
      ) : (
        <PluginRows
          rows={visible}
          selecting={selecting}
          selectedIds={selectedIds}
          onToggleSelect={onToggleSelect}
          actionBusyId={actionBusyId}
          onToggleEnable={onToggleEnable}
          onOpenDetail={onOpenDetail}
          resetKey={resetKey}
        />
      )}
    </div>
  );
}
