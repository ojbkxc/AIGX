/**
 * 卡片（照 A2A plugins-cards.tsx）。
 *
 * 每张卡片展示真实字段；Magpie 行安装/启用禁用 + 原因（AIGX 无脚本宿主）；
 * 原生行提供「查看详情」（= 校验并安装入口，按 AIGX 审批流）与「打开管理页」。
 * 指标缺失显示「未知」而不是 0。
 */
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import {
  Download,
  ShieldAlert,
  ShieldCheck,
  Star,
  type LucideIcon,
} from 'lucide-react';
import PluginIcon from '../../components/plugins/PluginIcon';
import { Badge, Button } from '../../components/ui';
import { ecosystemOf, tierOf, type PluginRow } from './mappers';

function Metric({ icon: Icon, value, label }: { icon: LucideIcon; value: number | null; label: string }) {
  const { t } = useTranslation();
  return (
    <span className="plugins-metric" title={label}>
      <Icon size={13} aria-hidden="true" />
      {value === null ? <span className="plugins-metric-unknown">{t('未知')}</span> : value.toLocaleString()}
    </span>
  );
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
  // 采集/定时行在安装管理页归到对应 section（带 kind），避免落到岌岖的 provider 详情锁。
  if (row.family === 'local_collector' || row.family === 'scheduled_task') {
    return row.family === 'local_collector'
      ? '/plugin-installations?kind=local_collector'
      : '/plugin-installations?kind=scheduled_task';
  }
  const eco = ecosystemOf(row);
  return `/plugin-installations?ecosystem=${encodeURIComponent(eco)}&source=${encodeURIComponent(row.sourceName ?? '')}&entry=${encodeURIComponent(row.entryId)}`;
}

export function PluginCard({
  row,
  selecting = false,
  selected = false,
  onToggleSelect,
  actionBusyId,
  onToggleEnable,
  onOpenDetail,
}: {
  row: PluginRow;
  selecting?: boolean;
  selected?: boolean;
  onToggleSelect?: (entryId: string, checked: boolean) => void;
  actionBusyId?: string | null;
  onToggleEnable?: (row: PluginRow, nextEnabled: boolean) => void;
  onOpenDetail: (row: PluginRow) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const eco = ecosystemOf(row);
  const tier = tierOf(row);
  const isMagpie = row.kind === 'magpie-catalog';
  const selectable = selecting && !isMagpie && row.installed === true && row.installRevision != null && Boolean(onToggleSelect);
  const canToggle = !isMagpie && row.installed === true && row.installRevision != null && Boolean(onToggleEnable)
    && (row.installState === 'enabled' || row.installState === 'disabled' || row.installState === 'approved');
  const nextEnabled = row.installState !== 'enabled';
  const isBusy = actionBusyId === row.entryId;
  return (
    <li className="plugins-card" data-kind={row.kind}>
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
            {row.version && <span>v{row.version}</span>}
          </span>
        </div>
        <InstallBadge row={row} />
      </div>

      <div className="plugins-card-tags">
        <Badge tone={eco === 'magpie' ? 'agent2api' : eco === 'a2a' ? 'info' : 'neutral'}>
          {eco === 'magpie' ? 'Magpie' : eco === 'a2a' ? 'Agent2API' : t('自定义源')}
        </Badge>
        <Badge tone={tier === 'official' ? 'success' : tier === 'recommended' ? 'info' : 'neutral'}>
          {tier === 'official' ? t('官方') : tier === 'recommended' ? t('推荐') : t('社区')}
        </Badge>
        {row.trust === 'verified' ? (
          <span className="plugins-trust" title={t('来源已核验')}><ShieldCheck size={13} aria-hidden="true" /></span>
        ) : (
          <span className="plugins-trust plugins-trust--warn" title={t('来源未核验')}><ShieldAlert size={13} aria-hidden="true" /></span>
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
          {row.unavailableReason ?? t('AIGX 当前无 Magpie 脚本宿主，仅支持目录浏览与筛选')}
        </p>
      )}

      <div className="plugins-card-actions">
        {isMagpie ? (
          <>
            <Button size="xs" variant="outline" disabled title={row.unavailableReason ?? t('AIGX 当前无 Magpie 脚本宿主')}>
              {t('安装')}
            </Button>
            <Button size="xs" variant="ghost" onClick={() => onOpenDetail(row)}>{t('详情')}</Button>
          </>
        ) : row.aigxInstallSupported ? (
          <Link className="btn btn-primary btn-xs" to={detailHref(row)}>
            {row.installed === true ? t('管理') : t('校验并安装')}
          </Link>
        ) : (
          <Button size="xs" variant="outline" disabled title={row.unavailableReason ?? t('没有可安装版本')}>{t('不可安装')}</Button>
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
        {!isMagpie && (
          <Button size="xs" variant="ghost" onClick={() => onOpenDetail(row)}>{t('详情')}</Button>
        )}
      </div>
    </li>
  );
}

export function PluginCards({
  rows, selecting, selectedIds, onToggleSelect, actionBusyId, onToggleEnable, onOpenDetail,
}: {
  rows: readonly PluginRow[];
  selecting?: boolean;
  selectedIds?: ReadonlySet<string>;
  onToggleSelect?: (entryId: string, checked: boolean) => void;
  actionBusyId?: string | null;
  onToggleEnable?: (row: PluginRow, nextEnabled: boolean) => void;
  onOpenDetail: (row: PluginRow) => void;
}): JSX.Element {
  return (
    <ul className="plugins-grid">
      {rows.map((row) => (
        <PluginCard
          key={row.key}
          row={row}
          selecting={selecting}
          selected={selectedIds?.has(row.entryId) ?? false}
          onToggleSelect={onToggleSelect}
          actionBusyId={actionBusyId}
          onToggleEnable={onToggleEnable}
          onOpenDetail={onOpenDetail}
        />
      ))}
    </ul>
  );
}

/** 列表（行）视图：紧凑表格，保留关键列。 */
export function PluginRows({
  rows, selecting, selectedIds, onToggleSelect, actionBusyId, onToggleEnable, onOpenDetail,
}: {
  rows: readonly PluginRow[];
  selecting?: boolean;
  selectedIds?: ReadonlySet<string>;
  onToggleSelect?: (entryId: string, checked: boolean) => void;
  actionBusyId?: string | null;
  onToggleEnable?: (row: PluginRow, nextEnabled: boolean) => void;
  onOpenDetail: (row: PluginRow) => void;
}): JSX.Element {
  const { t } = useTranslation();
  return (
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
            <th scope="col"><span className="plugins-visually-hidden">{t('操作')}</span></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const eco = ecosystemOf(row);
            const tier = tierOf(row);
            const selectable = selecting && row.kind !== 'magpie-catalog' && row.installed === true && row.installRevision != null && Boolean(onToggleSelect);
            return (
              <tr key={row.key} data-kind={row.kind}>
                {selecting && (
                  <td>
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
                <td>{eco === 'magpie' ? 'Magpie' : eco === 'a2a' ? 'Agent2API' : (row.sourceName || t('自定义源'))}</td>
                <td>{tier === 'official' ? t('官方') : tier === 'recommended' ? t('推荐') : t('社区')}</td>
                <td><InstallBadge row={row} /></td>
                <td>{row.version ? `v${row.version}` : '—'}</td>
                <td className="plugins-cell-actions">
                  {row.kind !== 'magpie-catalog' && row.installed === true && row.installRevision != null && onToggleEnable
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
                  {row.kind !== 'magpie-catalog' && row.aigxInstallSupported && (
                    <Link className="btn btn-primary btn-xs" to={detailHref(row)}>
                      {row.installed === true ? t('管理') : t('校验并安装')}
                    </Link>
                  )}
                  <Button size="xs" variant="ghost" onClick={() => onOpenDetail(row)}>{t('详情')}</Button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
