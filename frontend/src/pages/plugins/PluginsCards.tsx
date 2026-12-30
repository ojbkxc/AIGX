/**
 * 卡片与列表视图（对齐 A2A plugins-cards.tsx）。
 *
 * 展示真实字段：description、beta 版、publishedAt、开源仓库链接、来源核验、指标；
 * 支持启停、设置、更新日志、inline 更新/安装。指标缺失显示「未知」，绝不造假 0。
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import {
  Download,
  ExternalLink,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Star,
  type LucideIcon,
} from 'lucide-react';
import PluginIcon from '../../components/plugins/PluginIcon';
import { Badge, Button } from '../../components/ui';
import type { PluginSortKey } from './docs';
import { ecosystemOf, tierOf, type PluginRow } from './mappers';
import type { PluginNotesValue } from './PluginNotesDialog';

export const PLUGIN_PAGE_SIZE = 60;

function useWindowedRows(rows: readonly PluginRow[], resetKey?: string) {
  const [limit, setLimit] = useState(PLUGIN_PAGE_SIZE);
  useEffect(() => {
    setLimit(PLUGIN_PAGE_SIZE);
  }, [resetKey]);
  const shown = rows.length > limit ? rows.slice(0, limit) : rows;
  const remaining = Math.max(0, rows.length - shown.length);
  return {
    shown,
    remaining,
    loadMore: () => setLimit((prev) => prev + PLUGIN_PAGE_SIZE),
    showAll: () => setLimit(rows.length),
  };
}

function PaginationBar({ shown, total, onLoadMore, onShowAll }: {
  shown: number;
  total: number;
  onLoadMore: () => void;
  onShowAll: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="plugins-pagination" role="region" aria-label={t('分页加载')}>
      <span className="form-hint">
        {t('已显示 {{shown}} / {{total}} 个', { shown, total })}
      </span>
      <div className="plugins-badges">
        <Button size="xs" variant="outline" onClick={onLoadMore}>
          {t('加载更多')}
        </Button>
        <Button size="xs" variant="ghost" onClick={onShowAll}>
          {t('显示全部')}
        </Button>
      </div>
    </div>
  );
}

function Metric({ icon: Icon, value, label }: { icon: LucideIcon; value: number | null; label: string }) {
  const { t } = useTranslation();
  return (
    <span className="plugins-metric" title={label}>
      <Icon size={13} aria-hidden="true" />
      {value === null ? <span className="plugins-metric-unknown">{t('未知')}</span> : value.toLocaleString()}
    </span>
  );
}

function formatDate(ms: number): string {
  if (!ms || ms <= 0) return '';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatRelative(ms: number, t: (key: string, opts?: Record<string, unknown>) => string): string {
  if (!ms || ms <= 0) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return t('刚刚');
  if (diffSec < 3600) return t('{{n}} 分钟前', { n: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return t('{{n}} 小时前', { n: Math.floor(diffSec / 3600) });
  if (diffSec < 30 * 86400) return t('{{n}} 天前', { n: Math.floor(diffSec / 86400) });
  return formatDate(ms);
}

function timeLabel(ms: number, sort: PluginSortKey | undefined, t: (key: string, opts?: Record<string, unknown>) => string): string {
  if (sort === 'updated') return formatRelative(ms, t) || t('未知');
  return formatDate(ms) || t('—');
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false;
  return Boolean(target.closest('button, a, input, select, textarea, label, summary'));
}

function InstallBadge({ row }: { row: PluginRow }): JSX.Element {
  const { t } = useTranslation();
  if (row.installed === true) {
    const statusBadge = row.installState === 'approved'
      ? <Badge tone="info">{t('已批准 · 未启用')}</Badge>
      : row.installState === 'disabled'
        ? <Badge tone="neutral">{t('已停用')}</Badge>
        : row.installState === 'enabled' && (row.runtimeAuthorized === false || row.runnerAttached === false)
          ? <Badge tone="warning">{t('运行器未就绪')}</Badge>
          : <Badge tone="success">{t('已安装')}</Badge>;
    return (
      <span className="plugins-badges">
        {statusBadge}
        {row.updatable && <Badge tone="warning">{t('可更新')}</Badge>}
      </span>
    );
  }
  if (row.installed === false) return <Badge tone="neutral">{t('未安装')}</Badge>;
  return <Badge tone="neutral">{t('安装状态未确认')}</Badge>;
}

function detailHref(row: PluginRow): string {
  if (row.detailPath && row.key.startsWith('task-')) return row.detailPath;
  if (row.family === 'local_collector' || row.family === 'scheduled_task') {
    const source = row.sourceName ? '&source=' + encodeURIComponent(row.sourceName) : '';
    return `/plugin-installations?kind=${row.family}${source}&entry=${encodeURIComponent(row.entryId)}`;
  }
  const eco = ecosystemOf(row);
  return `/plugin-installations?ecosystem=${encodeURIComponent(eco)}&source=${encodeURIComponent(row.sourceName ?? '')}&entry=${encodeURIComponent(row.entryId)}`;
}

export function PluginCard({
  row,
  sort = 'default',
  selecting = false,
  selected = false,
  onToggleSelect,
  actionBusyId,
  onToggleEnable,
  onOpenDetail,
  onOpenNotes,
}: {
  row: PluginRow;
  sort?: PluginSortKey;
  selecting?: boolean;
  selected?: boolean;
  onToggleSelect?: (entryId: string, checked: boolean) => void;
  actionBusyId?: string | null;
  onToggleEnable?: (row: PluginRow, nextEnabled: boolean) => void;
  onOpenDetail: (row: PluginRow) => void;
  onOpenNotes?: (notes: PluginNotesValue) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const eco = ecosystemOf(row);
  const tier = tierOf(row);
  const isMagpie = row.kind === 'magpie-catalog';
  const isTaskPseudo = row.key.startsWith('task-');
  const selectable = selecting && !isMagpie && !isTaskPseudo && row.installed === true && row.installRevision != null && Boolean(onToggleSelect);
  const canToggle = !isMagpie && !isTaskPseudo && row.installed === true && row.installRevision != null && Boolean(onToggleEnable)
    && (row.installState === 'enabled' || row.installState === 'disabled' || row.installState === 'approved');
  const nextEnabled = row.installState !== 'enabled';
  const isBusy = actionBusyId === row.entryId;
  const dateText = row.publishedAtMs > 0 ? timeLabel(row.publishedAtMs, sort, t) : '';
  const safeRepo = row.homepage && /^https?:\/\//i.test(row.homepage) ? row.homepage : null;

  return (
    <li
      className="plugins-card"
      data-kind={row.kind}
      onClick={(e) => {
        if (isInteractiveTarget(e.target)) return;
        if (selectable && onToggleSelect) {
          onToggleSelect(row.entryId, !selected);
          return;
        }
        if (!isMagpie) onOpenDetail(row);
      }}
    >
      <div className="plugins-card-head">
        {selectable && onToggleSelect && (
          <input
            type="checkbox"
            className="plugins-select-box"
            aria-label={`${t('选择')} ${row.name}`}
            checked={selected}
            onChange={(e) => onToggleSelect(row.entryId, e.target.checked)}
          />
        )}
        <PluginIcon pluginId={row.entryId} providerIds={row.providerIds} label={row.name} family={row.family} size={30} />
        <div className="plugins-card-title">
          <span className="plugins-card-name" title={row.name}>{row.name}</span>
          <span className="plugins-card-sub">
            {row.sourceName && <span>{row.sourceName}</span>}
            <span>{row.version ? `v${row.version}` : '—'}</span>
            {dateText && <span>{dateText}</span>}
          </span>
        </div>
        <InstallBadge row={row} />
      </div>

      {row.description && (
        <p className="plugins-card-desc" title={row.description}>{row.description}</p>
      )}

      <div className="plugins-card-tags">
        <Badge tone={eco === 'magpie' ? 'agent2api' : eco === 'a2a' ? 'info' : 'neutral'}>
          {eco === 'magpie' ? 'Magpie' : eco === 'a2a' ? 'Agent2API' : t('自定义源')}
        </Badge>
        <Badge tone={tier === 'official' ? 'success' : tier === 'recommended' ? 'info' : 'neutral'}>
          {tier === 'official' ? t('官方') : tier === 'recommended' ? t('推荐') : t('社区')}
        </Badge>
        {row.prerelease && <Badge tone="warning">{t('beta 版')}</Badge>}
        {row.providers && row.providers.length > 1 && (
          <Badge tone="neutral">{t('{{count}} 家提供商', { count: row.providers.length })}</Badge>
        )}
        {row.trust === 'verified' ? (
          <span className="plugins-trust" title={t('来源已核验')}><ShieldCheck size={13} aria-hidden="true" /></span>
        ) : (
          <span className="plugins-trust plugins-trust--warn" title={t('来源未核验')}><ShieldAlert size={13} aria-hidden="true" /></span>
        )}
        {safeRepo && row.repository && (
          <a className="plugins-repo-link" href={safeRepo} target="_blank" rel="noopener noreferrer" title={row.repository}>
            <ExternalLink size={11} aria-hidden="true" />
          </a>
        )}
      </div>

      {(row.stars !== null || row.downloads !== null) && (
        <div className="plugins-card-metrics">
          <Metric icon={Star} value={row.stars} label={t('Star 数')} />
          <Metric icon={Download} value={row.downloads} label={t('下载量')} />
        </div>
      )}

      {isMagpie && !row.aigxInstallSupported && (
        <p className="plugins-card-reason" role="note">
          {row.unavailableReason ? t(row.unavailableReason) : t('AIGX 当前无 Magpie 脚本宿主，仅支持目录浏览与筛选')}
        </p>
      )}
      {!isMagpie && row.errored && (
        <p className="plugins-card-reason" role="note">
          {t('运行器未就绪或启动异常，可在详情中查看加载诊断。')}
        </p>
      )}

      <div className="plugins-card-actions">
        {isMagpie ? (
          <>
            <Button size="xs" variant="outline" disabled title={row.unavailableReason ? t(row.unavailableReason) : t('AIGX 当前无 Magpie 脚本宿主')}>
              {t('安装')}
            </Button>
            <Button size="xs" variant="ghost" onClick={() => onOpenDetail(row)}>{t('详情')}</Button>
          </>
        ) : isTaskPseudo ? (
          <Link className="btn btn-primary btn-xs" to={detailHref(row)}>{t('管理')}</Link>
        ) : row.updatable ? (
          <Button size="xs" variant="primary" onClick={() => onOpenDetail(row)}>{t('更新')}</Button>
        ) : row.aigxInstallSupported ? (
          <Link className="btn btn-primary btn-xs" to={detailHref(row)}>
            {row.installed === true ? t('管理') : t('校验并安装')}
          </Link>
        ) : (
          <Button size="xs" variant="outline" disabled title={row.unavailableReason ? t(row.unavailableReason) : t('没有可安装版本')}>{t('不可安装')}</Button>
        )}
        {canToggle && onToggleEnable && (
          <Button
            size="xs"
            variant="outline"
            loading={isBusy}
            disabled={actionBusyId !== null && actionBusyId !== undefined && !isBusy}
            onClick={() => onToggleEnable(row, nextEnabled)}
          >
            {nextEnabled ? t('启用') : t('停用')}
          </Button>
        )}
        {!isMagpie && !isTaskPseudo && (
          <Button size="xs" variant="ghost" onClick={() => onOpenDetail(row)} aria-label={t('详情')} title={row.installed === true ? t('设置') : t('详情')}>
            {row.installed === true ? <Settings size={13} aria-hidden="true" /> : t('详情')}
          </Button>
        )}
        {onOpenNotes && (row.notes || row.releasePage) && (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => onOpenNotes({
              name: row.name,
              version: row.version ?? '',
              notes: row.notes,
              page: row.releasePage,
              prerelease: row.prerelease,
            })}
          >
            {t('更新日志')}
          </Button>
        )}
      </div>
    </li>
  );
}

export function PluginCards({
  rows, sort = 'default', selecting, selectedIds, onToggleSelect, actionBusyId, onToggleEnable, onOpenDetail, onOpenNotes, resetKey,
}: {
  rows: readonly PluginRow[];
  sort?: PluginSortKey;
  selecting?: boolean;
  selectedIds?: ReadonlySet<string>;
  onToggleSelect?: (entryId: string, checked: boolean) => void;
  actionBusyId?: string | null;
  onToggleEnable?: (row: PluginRow, nextEnabled: boolean) => void;
  onOpenDetail: (row: PluginRow) => void;
  onOpenNotes?: (notes: PluginNotesValue) => void;
  resetKey?: string;
}): JSX.Element {
  const { shown, remaining, loadMore, showAll } = useWindowedRows(rows, resetKey);
  return (
    <>
      <ul className="plugins-grid">
        {shown.map((row) => (
          <PluginCard
            key={row.key}
            row={row}
            sort={sort}
            selecting={selecting}
            selected={selectedIds?.has(row.entryId) ?? false}
            onToggleSelect={onToggleSelect}
            actionBusyId={actionBusyId}
            onToggleEnable={onToggleEnable}
            onOpenDetail={onOpenDetail}
            onOpenNotes={onOpenNotes}
          />
        ))}
      </ul>
      {remaining > 0 && (
        <PaginationBar shown={shown.length} total={rows.length} onLoadMore={loadMore} onShowAll={showAll} />
      )}
    </>
  );
}

/** 列表（行）视图：紧凑表格，保留关键列；≤767px 通过 CSS 折叠为卡片布局。 */
export function PluginRows({
  rows, sort = 'default', selecting, selectedIds, onToggleSelect, actionBusyId, onToggleEnable, onOpenDetail, onOpenNotes, resetKey,
}: {
  rows: readonly PluginRow[];
  sort?: PluginSortKey;
  selecting?: boolean;
  selectedIds?: ReadonlySet<string>;
  onToggleSelect?: (entryId: string, checked: boolean) => void;
  actionBusyId?: string | null;
  onToggleEnable?: (row: PluginRow, nextEnabled: boolean) => void;
  onOpenDetail: (row: PluginRow) => void;
  onOpenNotes?: (notes: PluginNotesValue) => void;
  resetKey?: string;
}): JSX.Element {
  const { t } = useTranslation();
  const { shown, remaining, loadMore, showAll } = useWindowedRows(rows, resetKey);
  return (
    <>
      <div className="plugins-table-wrap">
        <table className="plugins-table">
          <thead>
            <tr>
              {selecting && <th scope="col"><span className="plugins-visually-hidden">{t('选择')}</span></th>}
              <th scope="col">{t('名称')}</th>
              <th scope="col">{t('来源')}</th>
              <th scope="col">{t('分级')}</th>
              <th scope="col">{t('状态')}</th>
              <th scope="col">{t('版本')}</th>
              <th scope="col">{t('更新时间')}</th>
              <th scope="col">{t('下载量')}</th>
              <th scope="col"><span className="plugins-visually-hidden">{t('操作')}</span></th>
            </tr>
          </thead>
          <tbody>
            {shown.map((row) => {
              const eco = ecosystemOf(row);
              const tier = tierOf(row);
              const isTaskPseudo = row.key.startsWith('task-');
              const selectable = selecting && row.kind !== 'magpie-catalog' && !isTaskPseudo && row.installed === true && row.installRevision != null && Boolean(onToggleSelect);
              return (
                <tr
                  key={row.key}
                  data-kind={row.kind}
                  data-selectable={selectable ? 'true' : undefined}
                  onClick={(e) => {
                    if (isInteractiveTarget(e.target)) return;
                    if (selectable && onToggleSelect) {
                      onToggleSelect(row.entryId, !(selectedIds?.has(row.entryId) ?? false));
                      return;
                    }
                    if (row.kind !== 'magpie-catalog') onOpenDetail(row);
                  }}
                >
                  {selecting && (
                    <td className="plugins-cell-select">
                      {selectable && onToggleSelect && (
                        <input
                          type="checkbox"
                          className="plugins-select-box"
                          aria-label={`${t('选择')} ${row.name}`}
                          checked={selectedIds?.has(row.entryId) ?? false}
                          onChange={(e) => onToggleSelect(row.entryId, e.target.checked)}
                        />
                      )}
                    </td>
                  )}
                  <td className="plugins-cell-name">
                    <span className="plugins-inline-identity">
                      <PluginIcon pluginId={row.entryId} providerIds={row.providerIds} label={row.name} family={row.family} size={20} />
                      <span>{row.name}</span>
                    </span>
                  </td>
                  <td data-label={t('来源')}>{eco === 'magpie' ? 'Magpie' : eco === 'a2a' ? 'Agent2API' : (row.sourceName || t('自定义源'))}</td>
                  <td data-label={t('分级')}>{tier === 'official' ? t('官方') : tier === 'recommended' ? t('推荐') : t('社区')}</td>
                  <td data-label={t('状态')}><InstallBadge row={row} /></td>
                  <td data-label={t('版本')}>{row.version ? `v${row.version}` : '—'}</td>
                  <td data-label={t('更新时间')}>{row.publishedAtMs > 0 ? timeLabel(row.publishedAtMs, sort, t) : '—'}</td>
                  <td data-label={t('下载量')}>{row.downloads === null ? t('未知') : row.downloads.toLocaleString()}</td>
                  <td className="plugins-cell-actions">
                    {row.kind !== 'magpie-catalog' && !isTaskPseudo && row.installed === true && row.installRevision != null && onToggleEnable
                      && (row.installState === 'enabled' || row.installState === 'disabled' || row.installState === 'approved') && (
                      <Button
                        size="xs"
                        variant="outline"
                        loading={actionBusyId === row.entryId}
                        disabled={actionBusyId !== null && actionBusyId !== undefined && actionBusyId !== row.entryId}
                        onClick={() => onToggleEnable(row, row.installState !== 'enabled')}
                      >
                        {row.installState === 'enabled' ? t('停用') : t('启用')}
                      </Button>
                    )}
                    {isTaskPseudo ? (
                      <Link className="btn btn-primary btn-xs" to={detailHref(row)}>{t('管理')}</Link>
                    ) : row.kind !== 'magpie-catalog' && row.aigxInstallSupported && (
                      <Link className="btn btn-primary btn-xs" to={detailHref(row)}>
                        {row.installed === true ? t('管理') : t('校验并安装')}
                      </Link>
                    )}
                    {!isTaskPseudo && (
                      <Button size="xs" variant="ghost" onClick={() => onOpenDetail(row)}>{t('详情')}</Button>
                    )}
                    {onOpenNotes && (row.notes || row.releasePage) && (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => onOpenNotes({
                          name: row.name,
                          version: row.version ?? '',
                          notes: row.notes,
                          page: row.releasePage,
                          prerelease: row.prerelease,
                        })}
                      >
                        {t('更新日志')}
                      </Button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {remaining > 0 && (
        <PaginationBar shown={shown.length} total={rows.length} onLoadMore={loadMore} onShowAll={showAll} />
      )}
    </>
  );
}
