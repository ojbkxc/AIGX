/**
 * 逐项明细弹窗 + 单项详情弹窗（对齐 A2A `ui-shared/maintenance-details.tsx`）。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import Badge from '../../components/ui/Badge';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import Pagination from '../../components/ui/Pagination';
import type { MaintenanceDetailView, MaintenanceItemView } from '../../types/a2a';
import {
  changeColumnTitle, duration, hasFailures, itemChange, itemMessage, scopeColumnTitle, sourceLabel,
  stamp, targetColumnTitle, taskLabel, versionSummary, type T,
} from './format';
import { ItemStatus, StatusFilter, type StatusFilterValue } from './shared';

const PAGE_SIZE = 10;

interface DetailProps {
  t: T;
  compact?: boolean;
  detail?: MaintenanceDetailView;
  loading: boolean;
  error: string;
  busy: boolean;
  onReload(): void;
  onClose(): void;
  onRetry(runId: string, itemId?: string): void;
  onAccount?(accountId: string): void;
}

export default function MaintenanceDetailDialog({
  t, compact = false, detail, loading, error, busy, onReload, onClose, onRetry, onAccount,
}: DetailProps): JSX.Element {
  const [filter, setFilter] = useState<StatusFilterValue>('all');
  const [provider, setProvider] = useState('');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<MaintenanceItemView | null>(null);
  const appliedDefault = useRef(false);

  useEffect(() => {
    if (!detail || appliedDefault.current) return;
    appliedDefault.current = true;
    if (detail.failed) setFilter('failed');
  }, [detail]);

  const taskId = detail?.taskId;
  const stalled = !detail || detail.status === 'running' || detail.status === 'interrupted';
  const providers = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of detail?.results ?? []) map.set(item.provider, item.providerLabel || item.provider);
    return [...map.entries()].sort((left, right) => left[1].localeCompare(right[1]));
  }, [detail]);
  const byProvider = (detail?.results ?? []).filter((item) => !provider || item.provider === provider);
  const rows = byProvider.filter((item) => filter === 'all' || item.status === filter);
  const counts: Record<StatusFilterValue, number> = {
    all: byProvider.length,
    failed: byProvider.filter((item) => item.status === 'failed').length,
    refreshed: byProvider.filter((item) => item.status === 'refreshed').length,
    skipped: byProvider.filter((item) => item.status === 'skipped').length,
  };
  const pageCount = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const current = Math.min(page, pageCount);
  const shown = rows.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
  const emptyText = detail?.status === 'running'
    ? t('维护正在执行，完成后会显示逐项结果')
    : detail?.status === 'interrupted'
      ? t('该次执行未完成，没有完整明细')
      : t('本轮没有符合条件的项目');
  const targetTitle = targetColumnTitle(t, taskId);
  const scopeTitle = scopeColumnTitle(t, taskId);
  const changeTitle = changeColumnTitle(t, taskId);
  const emptyScope = taskId === 'credentialMaintenance' || taskId === 'modelRefresh' ? t('未使用账号') : '—';
  /** 「账号 / 版本 / 来源」列：插件检查用版本摘要，账号类用账号名（与 A2A 同口径）。 */
  const showsVersion = taskId === 'pluginCatalogCheck' || taskId === 'installedScriptCheck' || taskId === 'magpiePluginCheck';
  const scopeText = (item: MaintenanceItemView): string => {
    const version = showsVersion ? versionSummary(item, taskId) : '';
    if (version) return version;
    return item.accountName || item.accountId || emptyScope;
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      title={detail ? `${taskLabel(t, detail.taskId)} · ${stamp(detail.startedAt)}` : t('执行明细')}
      footer={
        <>
          {detail && detail.taskId !== 'accountWarmup' && !stalled && hasFailures(detail) ? (
            <Button variant="outline" size="sm" className="mm-push" disabled={busy} onClick={() => onRetry(detail.id)}>
              {t('仅重试失败项')}
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" onClick={onClose}>{t('关闭')}</Button>
        </>
      }
    >
      <div className="mm-detail-body">
        <p className="mm-muted mm-detail-desc">
          {detail
            ? <>{stalled ? null : <>{t('本轮共 {{n}} 项', { n: detail.total })} · </>}{sourceLabel(t, detail.source)}{detail.durationMs != null ? <> · {duration(t, detail.durationMs)}</> : null}</>
            : t('正在读取维护记录…')}
        </p>
        {error ? (
          <div className="mm-alert" role="alert">
            <span>{error}</span>
            <Button size="xs" variant="outline" onClick={onReload}>{t('重新加载')}</Button>
          </div>
        ) : null}
        {loading && !detail ? (
          <div className="mm-loading"><Loader2 size={14} className="mm-spin" />{t('正在读取维护记录…')}</div>
        ) : null}
        {detail ? (
          <>
            {detail.error ? <div className="mm-alert mm-alert-warn" role="alert">{detail.error}</div> : null}
            <div className="mm-detail-filters">
              <StatusFilter t={t} value={filter} counts={counts} onChange={(next) => { setFilter(next); setPage(1); }} />
              {providers.length > 1 ? (
                <select
                  className="form-input mm-provider-select"
                  aria-label={targetTitle}
                  value={provider}
                  onChange={(event) => { setProvider(event.target.value); setPage(1); }}
                >
                  <option value="">{t('全部项目')}</option>
                  {providers.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              ) : null}
            </div>
            {compact ? (
              <div className="mm-detail-cards">
                {shown.map((item) => {
                  const changeText = itemChange(t, item, detail.taskId);
                  return (
                    <div className="mm-detail-card" key={item.id}>
                      <div className="mm-run-card-heading">
                        <strong className="mm-cell-wrap">{item.providerLabel || item.provider || '—'}</strong>
                        <ItemStatus t={t} item={item} />
                      </div>
                      <p className="mm-muted">
                        <span title={item.accountId ?? undefined}>{scopeText(item)}</span>
                        {' · '}
                        <span>{changeText}</span>
                      </p>
                      <p className="mm-reason mm-detail-card-msg">{itemMessage(t, item, detail.taskId)}</p>
                      <button type="button" className="mm-link-btn" onClick={() => setSelected(item)}>
                        {item.status === 'failed' ? t('查看原因') : t('查看详情')}
                      </button>
                    </div>
                  );
                })}
                {!shown.length ? <div className="mm-empty-card">{emptyText}</div> : null}
              </div>
            ) : (
              <div className="mm-table-wrap mm-detail-scroll">
                <table className="mm-table mm-detail-table">
                  <thead>
                    <tr>
                      <th>{targetTitle}</th>
                      <th>{scopeTitle}</th>
                      <th>{t('结果')}</th>
                      <th>{changeTitle}</th>
                      <th>{t('原因 / 说明')}</th>
                      <th>{t('操作')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((item) => {
                      const changeText = itemChange(t, item, detail.taskId);
                      return (
                        <tr key={item.id}>
                          <td className="mm-cell-wrap">{item.providerLabel || item.provider || '—'}</td>
                          <td className="mm-cell-wrap">
                            <div className="mm-cell-stack">
                              <span title={item.accountId ?? item.accountName ?? undefined}>{scopeText(item)}</span>
                              {item.warmupGroup || item.warmupModel ? (
                                <span className="mm-muted">
                                  {[item.warmupGroup === 'default' ? t('默认配额') : item.warmupGroup, item.warmupModel].filter(Boolean).join(' · ')}
                                </span>
                              ) : null}
                            </div>
                          </td>
                          <td><ItemStatus t={t} item={item} /></td>
                          <td title={changeText}>{changeText}</td>
                          <td className="mm-reason">{itemMessage(t, item, detail.taskId)}</td>
                          <td>
                            <button type="button" className="mm-link-btn" onClick={() => setSelected(item)}>
                              {item.status === 'failed' ? t('查看原因') : t('查看详情')}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                    {!shown.length ? (
                      <tr><td colSpan={6} className="mm-empty-cell">{emptyText}</td></tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
            )}
            {detail.metadata ? (
              <div className="mm-metadata">
                <span>{detail.taskId === 'pluginCatalogCheck'
                  ? t('原生插件目录')
                  : detail.taskId === 'magpiePluginCheck'
                    ? t('喜鹊清单')
                    : detail.taskId === 'installedScriptCheck'
                      ? t('已安装脚本插件')
                      : `${t('模型基础信息')} · models.dev`}</span>
                <ItemStatus t={t} item={detail.metadata} />
                <span>{detail.taskId === 'modelRefresh' && detail.metadata.status === 'refreshed'
                  ? t('已更新 {{n}} 条', { n: detail.metadata.count ?? 0 })
                  : itemMessage(t, detail.metadata, detail.taskId)}</span>
              </div>
            ) : null}
            <div className="mm-detail-footer">
              <span>{t('重试生成新记录，不覆盖本次结果')}</span>
              {rows.length > PAGE_SIZE ? (
                <span className="mm-push">
                  <Pagination page={current} totalPages={pageCount} onChange={setPage} />
                </span>
              ) : null}
            </div>
          </>
        ) : null}
      </div>
      {selected && detail ? (
        <MaintenanceItemDialog
          t={t}
          item={selected}
          detail={detail}
          busy={busy}
          onClose={() => setSelected(null)}
          onRetry={(itemId) => onRetry(detail.id, itemId)}
          onAccount={onAccount}
        />
      ) : null}
    </Modal>
  );
}

/** 单项详情弹窗（A2A `MaintenanceItemDialog`）。 */
export function MaintenanceItemDialog({
  t, item, detail, busy, onClose, onRetry, onAccount,
}: {
  t: T;
  item: MaintenanceItemView;
  detail: MaintenanceDetailView;
  busy: boolean;
  onClose(): void;
  onRetry(itemId: string): void;
  onAccount?(accountId: string): void;
}): JSX.Element {
  const credential = detail.taskId === 'credentialMaintenance';
  const model = detail.taskId === 'modelRefresh';
  const scopeTitle = scopeColumnTitle(t, detail.taskId);
  const showsVersion = detail.taskId === 'pluginCatalogCheck' || detail.taskId === 'installedScriptCheck' || detail.taskId === 'magpiePluginCheck';
  const scopeValue = showsVersion
    ? (versionSummary(item, detail.taskId) || item.accountName || item.accountId || '—')
    : (item.accountName || item.accountId || (credential || model ? t('未使用账号') : '—'));
  const facts: Array<[string, string]> = [
    [t('执行时间'), stamp(detail.startedAt)],
    [t('触发方式'), sourceLabel(t, detail.source)],
    [scopeTitle, scopeValue],
    [t('耗时'), duration(t, item.durationMs)],
    ...(credential
      ? [[t('刷新前有效期'), stamp(item.expiresBefore)] as [string, string],
          [t('刷新后有效期'), stamp(item.expiresAfter)] as [string, string]]
      : model
        ? [[t('模型目录'), itemChange(t, item, 'modelRefresh')] as [string, string],
            [t('目录最近更新时间'), stamp(item.refreshedAt)] as [string, string]]
        : [
            [t('检查结果'), itemChange(t, item, detail.taskId)] as [string, string],
            ...(item.latestVersion ? [[t('最新版本'), item.latestVersion] as [string, string]] : []),
          ]),
    ...(item.retryAt ? [[t('建议重试时间'), stamp(item.retryAt)] as [string, string]] : []),
  ];
  return (
    <Modal
      open
      onClose={onClose}
      size="sm"
      title={`${item.providerLabel || item.provider} · ${taskLabel(t, detail.taskId)}`}
      footer={
        <>
          {item.accountId && onAccount ? (
            <Button variant="outline" size="sm" className="mm-push" onClick={() => { onAccount(item.accountId!); onClose(); }}>
              {t('去账号页处理')}
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" onClick={onClose}>{t('关闭')}</Button>
          {detail.taskId !== 'accountWarmup' && item.status === 'failed' && !item.invalid ? (
            <Button size="sm" disabled={busy} onClick={() => { onRetry(item.id); onClose(); }}>
              {t('仅重试这一项')}
            </Button>
          ) : null}
        </>
      }
    >
      <div className="mm-item-body">
        <p className="mm-muted">{t('执行时的结果快照，不随后续状态变化而改变')}</p>
        <div className="mm-item-status">
          <Badge tone={item.status === 'refreshed' ? 'success' : item.status === 'failed' ? 'danger' : 'neutral'}>
            {item.status === 'refreshed' ? t('成功') : item.status === 'failed' ? t('失败') : t('跳过')}
          </Badge>
          {item.fixed ? <span className="mm-sep">·</span> : null}
          {item.fixed ? <span>{t('固定模型清单')}</span> : null}
        </div>
        <p className="mm-item-msg">{itemMessage(t, item, detail.taskId)}</p>
        {item.status === 'failed' && item.message ? (
          <div className="mm-raw-detail">{item.message}</div>
        ) : null}
        <dl className="mm-facts">
          {facts.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <p className="mm-muted">{t('仅记录状态与结果，不展示密钥或令牌。')}</p>
      </div>
    </Modal>
  );
}
