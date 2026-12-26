import { useTranslation } from 'react-i18next';
import type { TaskJob, TaskJobRun } from '../../api/taskPlugins';
import { Badge, Button, Modal, SkeletonList } from '../../components/ui';
import {
  formatTaskDateTime,
  formatTaskDuration,
  runStatusKind,
  runTriggerLabel,
} from './scheduledUtils';

export type ScheduledJobHistoryDialogProps = {
  job: TaskJob | null;
  runs: readonly TaskJobRun[];
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onRefresh: () => void;
  onClear: () => void;
};

/**
 * A2A v3.7.4 `TaskJobHistorySheet` 1:1：最近 50 条运行记录，
 * 每条含状态徽章、触发来源、开始时间 + 耗时、错误与输出。
 */
export default function ScheduledJobHistoryDialog({
  job,
  runs,
  loading,
  error,
  onClose,
  onRefresh,
  onClear,
}: ScheduledJobHistoryDialogProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const lang = i18n?.language;

  return (
    <Modal
      open={job !== null}
      onClose={onClose}
      title={job ? `${t('运行记录')} · ${job.name}` : t('运行记录')}
      size="md"
      footer={<Button variant="outline" size="sm" onClick={onClose}>{t('完成')}</Button>}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span className="scheduled-meta">{t('最多保留最近 50 条执行日志')}</span>
          <div style={{ display: 'flex', gap: 6 }}>
            <Button size="xs" variant="outline" disabled={loading} onClick={onRefresh}>{error ? t('重试') : t('刷新')}</Button>
            <Button size="xs" variant="ghost" disabled={runs.length === 0 || loading || !!error} onClick={onClear}>
              {t('清空记录')}
            </Button>
          </div>
        </div>

        {loading ? (
          <SkeletonList rows={3} />
        ) : error ? (
          <div className="scheduled-alert" role="alert">{error}</div>
        ) : runs.length === 0 ? (
          <div className="scheduled-empty" role="status">
            <div className="scheduled-empty-title">{t('暂无运行记录')}</div>
            <div className="scheduled-empty-desc">
              {t('点击任务行的「运行」或等待定时调度触发后，日志会显示在这里。')}
            </div>
          </div>
        ) : (
          <div className="scheduled-runs">
            {runs.map((run) => {
              const kind = runStatusKind(run.status, run.failureCode);
              const outputText = run.output ? run.output.trimEnd() : '';
              return (
                <div key={run.id} className="scheduled-run" data-testid="scheduled-run">
                  <div className="scheduled-run-head">
                    <div className="scheduled-run-badges">
                      {kind === 'uncertain' ? (
                        <span title={t('结果未知：执行被中断或无法确认结果，不会自动重跑')}>
                          <Badge tone="warning">{t('结果未知')}</Badge>
                        </span>
                      ) : kind === 'stopped' ? (
                        <span title={t('任务被用户停止，不会自动重跑')}>
                          <Badge tone="neutral">{t('已停止')}</Badge>
                        </span>
                      ) : (
                        <Badge tone={kind === 'success' ? 'success' : kind === 'failed' ? 'danger' : 'info'}>
                          {kind === 'success' ? t('成功') : kind === 'failed' ? t('失败') : t('运行中')}
                        </Badge>
                      )}
                      <Badge tone="neutral">{t(runTriggerLabel(run.triggerType, run.triggerLabel))}</Badge>
                    </div>
                    <span className="scheduled-run-time">
                      {formatTaskDateTime(run.startedAt, lang)}
                      {run.durationMs !== null ? ` · ${formatTaskDuration(run.durationMs)}` : ''}
                    </span>
                  </div>
                  {run.error ? <div className="scheduled-run-error">{run.error}</div> : null}
                  {outputText ? <pre className="scheduled-run-output">{outputText}</pre> : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
}
