/**
 * 批量操作队列弹窗（对齐 A2A PluginBatchDialog / plugins-batch-view）：
 * 支持状态筛选（全部 / 待处理 / 已完成 / 失败）、逐项移除、实时进度与失败重试；
 * 结果区分「已完成 / 已完成，需检查（权限变化未自动批准）/ 结果待确认（回执未确认，需刷新核对）」，
 * 并展示每个插件受影响的账号数与卸载后保留的账号数据。
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Modal } from '../../components/ui';
import type { PluginSource } from '../../api/pluginCenter';
import type { PluginRow } from './mappers';

export type BatchActionKind = 'enable' | 'disable' | 'update' | 'uninstall';

export type BatchItemStatus = 'pending' | 'running' | 'done' | 'warning' | 'failed' | 'unconfirmed';

export type BatchQueueItem = {
  row: PluginRow;
  status: BatchItemStatus;
  confirmedSource?: PluginSource;
  conflict?: boolean;
  error?: string;
};

const ACTION_TITLE: Record<BatchActionKind, string> = {
  enable: '批量启用插件',
  disable: '批量停用插件',
  update: '批量更新插件',
  uninstall: '批量卸载插件',
};

const STATUS_LABEL: Record<BatchItemStatus, string> = {
  pending: '待处理',
  running: '处理中…',
  done: '已完成',
  warning: '已完成，需检查',
  failed: '失败',
  unconfirmed: '结果待确认',
};

const STATUS_TONE: Record<BatchItemStatus, 'success' | 'warning' | 'danger' | 'info' | 'neutral'> = {
  pending: 'neutral',
  running: 'info',
  done: 'success',
  warning: 'warning',
  failed: 'danger',
  unconfirmed: 'warning',
};

export function PluginBatchDialog({
  open,
  action,
  items,
  running,
  accounts,
  onRemove,
  onStart,
  onRetryFailed,
  onClose,
}: {
  open: boolean;
  action: BatchActionKind;
  items: BatchQueueItem[];
  running: boolean;
  /** 只读影响预览：entryId → 受影响账号数。缺失（未取到）时不显示数字。 */
  accounts?: Record<string, number>;
  onRemove: (entryId: string) => void;
  onStart: () => void;
  onRetryFailed: () => void;
  onClose: () => void;
}): JSX.Element | null {
  const { t } = useTranslation();
  const [filter, setFilter] = useState<'all' | 'pending' | 'done' | 'failed'>('all');

  if (!open) return null;

  const isPending = (status: BatchItemStatus) => status === 'pending' || status === 'running';
  const isDone = (status: BatchItemStatus) => status === 'done' || status === 'warning';
  const isFailed = (status: BatchItemStatus) => status === 'failed' || status === 'unconfirmed';

  const counts = {
    all: items.length,
    pending: items.filter((i) => isPending(i.status)).length,
    done: items.filter((i) => isDone(i.status)).length,
    failed: items.filter((i) => isFailed(i.status)).length,
  };
  const warnings = items.filter((i) => i.status === 'warning').length;
  const unconfirmed = items.filter((i) => i.status === 'unconfirmed').length;
  const succeeded = items.filter((i) => i.status === 'done').length;
  const failedOnly = items.filter((i) => i.status === 'failed').length;
  const visible = filter === 'all'
    ? items
    : filter === 'pending'
      ? items.filter((i) => isPending(i.status))
      : filter === 'done'
        ? items.filter((i) => isDone(i.status))
        : items.filter((i) => isFailed(i.status));
  const doneRatio = items.length > 0
    ? Math.round(((succeeded + warnings + failedOnly + unconfirmed) / items.length) * 100)
    : 0;
  const affectedAccounts = items.reduce((sum, item) => sum + (accounts?.[item.row.entryId] ?? 0), 0);
  const finished = succeeded + warnings + failedOnly + unconfirmed > 0;

  return (
    <Modal open onClose={onClose} title={t(ACTION_TITLE[action])} size="md">
      <div className="plugins-batch-dialog" data-testid="plugin-batch-dialog">
        {action === 'uninstall' && (
          <p className="plugins-detail-note" role="note" style={{ margin: 0 }}>
            {t('卸载后账号数据不会删除，但对应插件将无法继续派发。')}
            {affectedAccounts > 0 && ` ${t('保留 {{count}} 个账号的数据', { count: affectedAccounts })}`}
          </p>
        )}
        {action === 'update' && (
          <p className="plugins-detail-note" role="note" style={{ margin: 0 }}>
            {t('按目录快照真实校验并升级（含社区/自定义源）；权限有变化的项不自动批准。')}
          </p>
        )}

        {unconfirmed > 0 && (
          <p className="plugins-detail-note" role="alert" style={{ margin: 0 }}>
            {t('本批操作已暂停，请先刷新插件状态')}
          </p>
        )}

        <div className="plugins-seg-group" role="group" aria-label={t('队列状态筛选')}>
          {(['all', 'pending', 'done', 'failed'] as const).map((key) => (
            <button
              key={key}
              type="button"
              className="plugins-seg"
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {key === 'all' ? t('全部') : key === 'pending' ? t('待处理') : key === 'done' ? t('已完成') : t('失败')}
              <span className="plugins-seg-count" aria-hidden="true">{counts[key]}</span>
            </button>
          ))}
        </div>

        {(running || finished) && (
          <div className="plugins-progress-bar" aria-label={t('执行进度')}>
            <div className="plugins-progress-fill" style={{ width: `${doneRatio}%` }} />
          </div>
        )}

        {finished && (
          <p className="form-hint" role="status" style={{ margin: 0 }}>
            {t('完成 {{done}} 个 · 失败 {{failed}} 个 · 需检查 {{warnings}} 个', {
              done: succeeded,
              failed: failedOnly + unconfirmed,
              warnings: warnings + unconfirmed,
            })}
          </p>
        )}

        <ul className="plugins-queue-list">
          {visible.map(({ row, status, error }) => {
            const affected = accounts?.[row.entryId];
            return (
              <li key={row.entryId} className="plugins-queue-item">
                <div className="plugins-queue-head">
                  <strong>{row.name}</strong>
                  {action === 'update' && row.updateCandidate && (
                    <span className="form-hint">v{row.updateCandidate.current_version} → v{row.updateCandidate.candidate_version}</span>
                  )}
                  <div className="plugins-badges">
                    <Badge tone={STATUS_TONE[status]}>{t(STATUS_LABEL[status])}</Badge>
                    {!running && status === 'pending' && (
                      <Button size="xs" variant="ghost" onClick={() => onRemove(row.entryId)}>{t('移除')}</Button>
                    )}
                  </div>
                </div>
                {typeof affected === 'number' && affected > 0 && (
                  <p className="plugins-card-reason" style={{ margin: 0 }}>
                    {t('{{count}} 个账号受影响', { count: affected })}
                  </p>
                )}
                {error && <p className="plugins-card-reason" style={{ margin: 0 }}>{error}</p>}
              </li>
            );
          })}
        </ul>

        <div className="plugins-detail-actions">
          {!running && !unconfirmed && items.some(item => item.status === 'failed' && !item.conflict) && (
            <Button variant="outline" size="sm" onClick={() => { setFilter('all'); onRetryFailed(); }}>
              {t('重试失败项')}
            </Button>
          )}
          {counts.pending > 0 && !unconfirmed && (
            <Button variant={action === 'uninstall' ? 'danger' : 'primary'} size="sm" loading={running} onClick={onStart}>
              {t('开始执行')} ({counts.pending})
            </Button>
          )}
          <Button variant="outline" size="sm" disabled={running} onClick={onClose}>
            {t('关闭')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
