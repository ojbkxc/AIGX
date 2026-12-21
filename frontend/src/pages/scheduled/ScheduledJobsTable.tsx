import { useTranslation } from 'react-i18next';
import type { TaskJob, TaskPlugin } from '../../api/taskPlugins';
import { Badge, Button, Select, Switch } from '../../components/ui';
import {
  formatTaskDateTime,
  formatTaskDuration,
  jobStatusKind,
  taskScheduleTemplate,
} from './scheduledUtils';

function downloadSchedule(job: TaskJob): void {
  const file = new Blob([JSON.stringify(taskScheduleTemplate(job), null, 2) + '\n'], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'aigx-task-schedule.json';
  document.body.append(link);
  try { link.click(); } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export type ScheduledJobsTableProps = {
  jobs: readonly TaskJob[];
  pluginMap: ReadonlyMap<string, TaskPlugin>;
  proxySupported: boolean;
  busyJobId: string;
  onToggle: (job: TaskJob, enabled: boolean) => void;
  onRun: (job: TaskJob) => void;
  onStop: (job: TaskJob) => void;
  onConfigure: (job: TaskJob) => void;
  onHistory: (job: TaskJob) => void;
  onDuplicate: (job: TaskJob) => void;
  onDelete: (job: TaskJob) => void;
  /** Only used when the deployment reports `proxy_supported=true` (never on AIGX today). */
  onProxyChange?: (job: TaskJob, proxyId: string) => void;
};

/**
 * A2A v3.7.4 定时任务表（6 列：任务与状态 / 执行计划 / 网络代理 / 最近执行 / 启用 / 操作）。
 * 所有动作按钮都调真实接口；不可用态（插件缺失、无代理池）禁用并带 title 原因。
 */
export default function ScheduledJobsTable({
  jobs,
  pluginMap,
  proxySupported,
  busyJobId,
  onToggle,
  onRun,
  onStop,
  onConfigure,
  onHistory,
  onDuplicate,
  onDelete,
  onProxyChange,
}: ScheduledJobsTableProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const lang = i18n?.language;

  return (
    <div className="scheduled-table-wrap">
      <table className="scheduled-table" id="scheduled-jobs-table">
        <colgroup>
          <col className="col-job" />
          <col className="col-schedule" />
          <col className="col-proxy" />
          <col className="col-last" />
          <col className="col-enabled" />
          <col className="col-actions" />
        </colgroup>
        <thead>
          <tr>
            <th>{t('任务与状态')}</th>
            <th>{t('执行计划')}</th>
            <th>{t('网络代理')}</th>
            <th>{t('最近执行')}</th>
            <th>{t('启用')}</th>
            <th>{t('操作')}</th>
          </tr>
        </thead>
        <tbody>
          {jobs.map((job) => {
            const plugin = pluginMap.get(job.pluginId);
            const pluginAvailable = Boolean(plugin && plugin.enabled !== false);
            const kind = jobStatusKind(job.lastStatus);
            const running = kind === 'running';
            const busy = busyJobId === job.id;
            const summaryEntries = Object.entries(job.statusSummary || {});
            return (
              <tr key={job.id} data-testid="scheduled-job-row" data-job-id={job.id}>
                <td>
                  <div className="scheduled-job-cell">
                    <div className="scheduled-job-head">
                      <span className="scheduled-job-name">{job.name}</span>
                      <Badge tone="neutral">{plugin?.name || job.pluginId}</Badge>
                      {!plugin ? (
                        <Badge tone="warning">{t('插件未安装')}</Badge>
                      ) : plugin.enabled === false ? (
                        <Badge tone="neutral">{t('插件已停用')}</Badge>
                      ) : null}
                    </div>
                    {summaryEntries.length > 0 ? (
                      <div className="scheduled-summary">
                        {summaryEntries.map(([key, value]) => {
                          const def = plugin?.statusFields.find((item) => item.key === key);
                          return (
                            <Badge key={key} tone="neutral" className="scheduled-summary-badge">
                              {def ? `${def.label}：${value}` : value}
                            </Badge>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                </td>

                <td>
                  <div className="scheduled-cell-stack">
                    <code className="scheduled-cron">{job.cronExpression}</code>
                    <span className="scheduled-meta">
                      {job.enabled && job.nextRunAt
                        ? t('下次：{{time}}', { time: formatTaskDateTime(job.nextRunAt, lang) })
                        : t('未调度')}
                    </span>
                  </div>
                </td>

                <td>
                  <div className="scheduled-cell-stack">
                    {proxySupported ? (
                      <Select
                        aria-label={t('网络代理')}
                        className="scheduled-proxy-select"
                        value={job.proxyId || '__system__'}
                        disabled={busy}
                        onChange={(event) => {
                          const next = event.target.value === '__system__' ? '' : event.target.value;
                          if (next !== (job.proxyId || '')) onProxyChange?.(job, next);
                        }}
                      >
                        <option value="__system__">{t('系统代理')}</option>
                      </Select>
                    ) : (
                      <>
                        <Select
                          aria-label={t('网络代理')}
                          className="scheduled-proxy-select"
                          value="__unsupported__"
                          disabled
                          title={t('AIGX 没有任务网络代理池')}
                          onChange={() => undefined}
                        >
                          <option value="__unsupported__">{t('不支持')}</option>
                        </Select>
                        <span className="scheduled-proxy-unsupported">{t('AIGX 无任务网络代理')}</span>
                      </>
                    )}
                  </div>
                </td>

                <td>
                  <div className="scheduled-cell-stack">
                    <div className="scheduled-cell-stack" style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      {running ? (
                        <Badge tone="info">{t('运行中')}</Badge>
                      ) : kind === 'success' ? (
                        <Badge tone="success">{t('成功')}</Badge>
                      ) : kind === 'failed' ? (
                        <span className="scheduled-failed-badge" title={job.lastError || ''}>
                          <Badge tone="danger">{t('失败')}</Badge>
                        </span>
                      ) : (
                        <span className="scheduled-meta">{t('尚未运行')}</span>
                      )}
                      {job.lastDurationMs !== null && !running ? (
                        <span className="scheduled-meta">{formatTaskDuration(job.lastDurationMs)}</span>
                      ) : null}
                    </div>
                    {job.lastRunAt ? (
                      <span className="scheduled-meta">{formatTaskDateTime(job.lastRunAt, lang)}</span>
                    ) : null}
                    {kind === 'failed' && job.lastError ? (
                      <span className="scheduled-error" title={job.lastError}>{job.lastError}</span>
                    ) : null}
                  </div>
                </td>

                <td>
                  <Switch
                    checked={job.enabled}
                    disabled={busy || (!job.enabled && !pluginAvailable)}
                    ariaLabel={t('启用定时任务')}
                    onChange={(checked) => onToggle(job, checked)}
                  />
                </td>

                <td>
                  <div className="scheduled-actions">
                    <Button
                      size="xs"
                      variant={running ? 'danger' : 'outline'}
                      disabled={busy || (!running && !pluginAvailable)}
                      onClick={() => (running ? onStop(job) : onRun(job))}
                    >
                      {running ? t('停止') : t('运行')}
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!plugin}
                      title={!plugin ? t('该任务关联的插件未安装') : undefined}
                      onClick={() => onConfigure(job)}
                    >
                      {t('配置')}
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => onHistory(job)}>{t('记录')}</Button>
                    <Button size="xs" variant="ghost" onClick={() => downloadSchedule(job)}>{t('导出调度模板（不含密钥）')}</Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy || !pluginAvailable}
                      onClick={() => onDuplicate(job)}
                    >
                      {t('复制')}
                    </Button>
                    <Button size="xs" variant="ghost" disabled={busy} onClick={() => onDelete(job)}>
                      {t('删除')}
                    </Button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
