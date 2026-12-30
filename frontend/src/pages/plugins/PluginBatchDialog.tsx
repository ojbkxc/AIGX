/**
 * 批量操作队列弹窗（对齐 A2A PluginBatchDialog）：
 * 支持状态筛选（全部 / 待处理 / 已完成 / 失败）、逐项移除、实时进度与失败重试。
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Modal } from '../../components/ui';
import type { PluginSource } from '../../api/pluginCenter';
import type { PluginRow } from './mappers';

export type BatchActionKind = 'enable' | 'disable' | 'update' | 'uninstall';

export type BatchItemStatus = 'pending' | 'running' | 'done' | 'failed';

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

export function PluginBatchDialog({
  open,
  action,
  items,
  running,
  onRemove,
  onStart,
  onRetryFailed,
  onClose,
}: {
  open: boolean;
  action: BatchActionKind;
  items: BatchQueueItem[];
  running: boolean;
  onRemove: (entryId: string) => void;
  onStart: () => void;
  onRetryFailed: () => void;
  onClose: () => void;
}): JSX.Element | null {
  const { t } = useTranslation();
  const [filter, setFilter] = useState<'all' | 'pending' | 'done' | 'failed'>('all');

  if (!open) return null;

  const counts = {
    all: items.length,
    pending: items.filter((i) => i.status === 'pending' || i.status === 'running').length,
    done: items.filter((i) => i.status === 'done').length,
    failed: items.filter((i) => i.status === 'failed').length,
  };
  const visible = filter === 'all'
    ? items
    : filter === 'pending'
      ? items.filter((i) => i.status === 'pending' || i.status === 'running')
      : items.filter((i) => i.status === filter);
  const doneRatio = items.length > 0 ? Math.round(((counts.done + counts.failed) / items.length) * 100) : 0;

  return (
    <Modal open onClose={onClose} title={t(ACTION_TITLE[action])} size="md">
      <div className="plugins-batch-dialog" data-testid="plugin-batch-dialog">
        {action === 'uninstall' && (
          <p className="plugins-detail-note" role="note" style={{ margin: 0 }}>
            {t('卸载后账号数据不会删除，但对应插件将无法继续派发。')}
          </p>
        )}
        {action === 'update' && (
          <p className="plugins-detail-note" role="note" style={{ margin: 0 }}>
            {t('按目录快照真实校验并升级（含社区/自定义源）；权限有变化的项不自动批准。')}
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

        {(running || counts.done > 0 || counts.failed > 0) && (
          <div className="plugins-progress-bar" aria-label={t('执行进度')}>
            <div className="plugins-progress-fill" style={{ width: `${doneRatio}%` }} />
          </div>
        )}

        <ul className="plugins-queue-list">
          {visible.map(({ row, status, error }) => (
            <li key={row.entryId} className="plugins-queue-item">
              <div className="plugins-queue-head">
                <strong>{row.name}</strong>
                {action === 'update' && row.updateCandidate && (
                  <span className="form-hint">v{row.updateCandidate.current_version} → v{row.updateCandidate.candidate_version}</span>
                )}
                <div className="plugins-badges">
                  <Badge tone={status === 'done' ? 'success' : status === 'failed' ? 'danger' : status === 'running' ? 'info' : 'neutral'}>
                    {status === 'done' ? t('已完成') : status === 'failed' ? t('失败') : status === 'running' ? t('处理中…') : t('待处理')}
                  </Badge>
                  {!running && status === 'pending' && (
                    <Button size="xs" variant="ghost" onClick={() => onRemove(row.entryId)}>{t('移除')}</Button>
                  )}
                </div>
              </div>
              {error && <p className="plugins-card-reason" style={{ margin: 0 }}>{error}</p>}
            </li>
          ))}
        </ul>

        <div className="plugins-detail-actions">
          {!running && items.some(item => item.status === 'failed' && !item.conflict) && (
            <Button variant="outline" size="sm" onClick={() => { setFilter('all'); onRetryFailed(); }}>
              {t('重试失败项')}
            </Button>
          )}
          {counts.pending > 0 && (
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
