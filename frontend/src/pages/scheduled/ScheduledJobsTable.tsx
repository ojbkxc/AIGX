import { useSyncExternalStore } from 'react';
import PluginIcon from '../../components/plugins/PluginIcon';
import { useTranslation } from 'react-i18next';
import type { TaskJob, TaskPlugin, TaskPluginInstallState } from '../../api/taskPlugins';
import { Badge, Button, Select, Switch } from '../../components/ui';
import {
  availabilityReason,
  formatTaskDateTime,
  formatTaskDuration,
  jobStatusKind,
  pluginAvailabilityOf,
} from './scheduledUtils';

const MOBILE_QUERY = '(max-width: 767px)';

function subscribeMobile(notify: () => void): () => void {
  const media = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(MOBILE_QUERY)
    : undefined;
  media?.addEventListener?.('change', notify);
  return () => media?.removeEventListener?.('change', notify);
}

function getMobileSnapshot(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? Boolean(window.matchMedia(MOBILE_QUERY).matches)
    : false;
}

export function useScheduledMobile(): boolean {
  return useSyncExternalStore(subscribeMobile, getMobileSnapshot, () => false);
}

export type ScheduledJobsTableProps = {
  jobs: readonly TaskJob[];
  pluginMap: ReadonlyMap<string, TaskPlugin>;
  installs: readonly TaskPluginInstallState[];
  proxySupported: boolean;
  /** 代理池中已启用的节点（`GET /api/task-jobs` 的 `proxies`）。 */
  proxies?: readonly { id: string; name: string }[];
  busyJobIds: ReadonlySet<string>;
  onToggle: (job: TaskJob, enabled: boolean) => void;
  onRun: (job: TaskJob) => void;
  onStop: (job: TaskJob) => void;
  onConfigure: (job: TaskJob) => void;
  onHistory: (job: TaskJob) => void;
  onDuplicate: (job: TaskJob) => void;
  onDelete: (job: TaskJob) => void;
  onExportTemplate: (job: TaskJob) => void;
  /** Only used when the deployment reports `proxy_supported=true` (never on AIGX today). */
  onProxyChange?: (job: TaskJob, proxyId: string) => void;
};

/**
 * A2A v3.7.4 定时任务表（桌面端 6 列：任务与状态 / 执行计划 / 网络代理 / 最近执行 / 启用 / 操作；
 * 窄屏 `<=767px` 自动切换为紧凑可访问卡片视图）。
 * 所有动作按钮都调真实接口；不可用态（插件缺失、无代理池）禁用并带 title 原因。
 */
export default function ScheduledJobsTable({
  jobs,
  pluginMap,
  installs,
  proxySupported,
  proxies = [],
  busyJobIds,
  onToggle,
  onRun,
  onStop,
  onConfigure,
  onHistory,
  onDuplicate,
  onDelete,
  onExportTemplate,
  onProxyChange,
}: ScheduledJobsTableProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const lang = i18n?.language;
  const isMobile = useScheduledMobile();

  const renderProxy = (job: TaskJob, busy: boolean) => {
    const label = t('网络代理：{{name}}', { name: job.name || job.id });
    if (proxySupported) {
      return (
        <Select
          aria-label={label}
          className="scheduled-proxy-select"
          value={job.proxyId || '__system__'}
          disabled={busy}
          onChange={(event) => {
            const next = event.target.value === '__system__' ? '' : event.target.value;
            if (next !== (job.proxyId || '')) onProxyChange?.(job, next);
          }}
        >
          <option value="__system__">{t('不使用代理（直连）')}</option>
          {proxies.map((proxy) => (
            <option key={proxy.id} value={proxy.id}>{proxy.name}</option>
          ))}
        </Select>
      );
    }
    return (
      <>
        <Select
          aria-label={label}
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
    );
  };

  const renderLastRun = (job: TaskJob, kind: ReturnType<typeof jobStatusKind>, running: boolean) => (
    <>
      <div className="scheduled-last-row">
        {running ? (
          <Badge tone="info">{t('运行中')}</Badge>
        ) : kind === 'success' ? (
          <Badge tone="success">{t('成功')}</Badge>
        ) : kind === 'failed' ? (
          <span className="scheduled-failed-badge" title={job.lastError || ''}>
            <Badge tone="danger">{t('失败')}</Badge>
          </span>
        ) : kind === 'stopped' ? (
          <span title={job.lastError || t('任务被用户停止，不会自动重跑')}>
            <Badge tone="neutral">{t('已停止')}</Badge>
          </span>
        ) : kind === 'uncertain' ? (
          <span title={job.lastError || t('结果未知：执行被中断或无法确认结果，不会自动重跑')}>
            <Badge tone="warning">{t('结果未知')}</Badge>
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
      {(kind === 'failed' || kind === 'uncertain' || kind === 'stopped') && job.lastError ? (
        <span className="scheduled-error" title={job.lastError}>{job.lastError}</span>
      ) : null}
    </>
  );

  const renderActions = (
    job: TaskJob,
    plugin: TaskPlugin | undefined,
    pluginAvailable: boolean,
    unavailableReason: string,
    running: boolean,
    busy: boolean,
    className: string,
  ) => (
    <div className={className}>
      <Button
        size="xs"
        variant={running ? 'danger' : 'outline'}
        disabled={busy || (!running && !pluginAvailable)}
        title={!running && !pluginAvailable ? unavailableReason : undefined}
        onClick={() => (running ? onStop(job) : onRun(job))}
      >
        {running ? t('停止') : t('运行')}
      </Button>
      <Button
        size="xs"
        variant="outline"
        disabled={!plugin}
        title={!plugin ? unavailableReason : undefined}
        onClick={() => onConfigure(job)}
      >
        {t('配置')}
      </Button>
      <Button size="xs" variant="ghost" onClick={() => onHistory(job)}>{t('记录')}</Button>
      <Button
        size="xs"
        variant="ghost"
        disabled={busy || !pluginAvailable}
        title={!pluginAvailable ? unavailableReason : undefined}
        onClick={() => onDuplicate(job)}
      >
        {t('复制')}
      </Button>
      <Button size="xs" variant="ghost" disabled={busy} onClick={() => onExportTemplate(job)}>
        {t('模板')}
      </Button>
      <Button size="xs" variant="ghost" disabled={busy} onClick={() => onDelete(job)}>
        {t('删除')}
      </Button>
    </div>
  );

  const renderSummary = (job: TaskJob, plugin: TaskPlugin | undefined) => {
    const summaryEntries = Object.entries(job.statusSummary || {});
    if (summaryEntries.length === 0) return null;
    return (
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
    );
  };

  if (isMobile) {
    return (
      <div className="scheduled-job-cards" data-testid="scheduled-job-cards">
        {jobs.map((job) => {
          const plugin = pluginMap.get(job.pluginId);
          const availability = pluginAvailabilityOf(job.pluginId, pluginMap, installs);
          const pluginAvailable = availability === 'ready';
          const unavailableReason = availability === 'ready'
            ? ''
            : t(availabilityReason(availability));
          const kind = jobStatusKind(job.lastStatus, job.lastFailureCode);
          const running = kind === 'running';
          const busy = busyJobIds.has(job.id);
          return (
            <article
              key={job.id}
              className="scheduled-job-card"
              data-testid="scheduled-job-card"
              data-job-id={job.id}
            >
              <div className="scheduled-job-card-head">
                <div className="scheduled-job-head">
                  <PluginIcon pluginId={job.pluginId} label={plugin?.name ?? job.pluginId} family="scheduled_task" size={20} />
                  <span className="scheduled-job-name">{job.name}</span>
                  <Badge tone="neutral">{plugin?.name || job.pluginId}</Badge>
                  {availability === 'ready' ? null : (
                    <span title={unavailableReason}>
                      <Badge tone={availability === 'not_installed' ? 'warning' : 'neutral'}>
                        {unavailableReason}
                      </Badge>
                    </span>
                  )}
                </div>
                <Switch
                  checked={job.enabled}
                  disabled={busy || (!job.enabled && !pluginAvailable)}
                  ariaLabel={t('启用定时任务：{{name}}', { name: job.name || job.id })}
                  onChange={(checked) => onToggle(job, checked)}
                />
              </div>

              {renderSummary(job, plugin)}

              <dl className="scheduled-job-card-meta">
                <div className="scheduled-job-card-row">
                  <dt>{t('执行计划')}</dt>
                  <dd>
                    <code className="scheduled-cron">{job.cronExpression}</code>
                    <span className="scheduled-meta">
                      {job.enabled && job.nextRunAt
                        ? t('下次：{{time}}', { time: formatTaskDateTime(job.nextRunAt, lang) })
                        : t('未调度')}
                    </span>
                  </dd>
                </div>
                <div className="scheduled-job-card-row">
                  <dt>{t('最近执行')}</dt>
                  <dd>{renderLastRun(job, kind, running)}</dd>
                </div>
                <div className="scheduled-job-card-row">
                  <dt>{t('网络代理')}</dt>
                  <dd>{renderProxy(job, busy)}</dd>
                </div>
              </dl>

              {renderActions(job, plugin, pluginAvailable, unavailableReason, running, busy, 'scheduled-job-card-actions')}
            </article>
          );
        })}
      </div>
    );
  }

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
            const availability = pluginAvailabilityOf(job.pluginId, pluginMap, installs);
            const pluginAvailable = availability === 'ready';
            const unavailableReason = availability === 'ready'
              ? ''
              : t(availabilityReason(availability));
            const kind = jobStatusKind(job.lastStatus, job.lastFailureCode);
            const running = kind === 'running';
            const busy = busyJobIds.has(job.id);
            return (
              <tr key={job.id} data-testid="scheduled-job-row" data-job-id={job.id}>
                <td>
                  <div className="scheduled-job-cell">
                    <div className="scheduled-job-head">
                      <PluginIcon pluginId={job.pluginId} label={plugin?.name ?? job.pluginId} family="scheduled_task" size={18} />
                      <span className="scheduled-job-name">{job.name}</span>
                      <Badge tone="neutral">{plugin?.name || job.pluginId}</Badge>
                      {availability === 'ready' ? null : (
                        <span title={unavailableReason}>
                          <Badge tone={availability === 'not_installed' ? 'warning' : 'neutral'}>
                            {unavailableReason}
                          </Badge>
                        </span>
                      )}
                    </div>
                    {renderSummary(job, plugin)}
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
                    {renderProxy(job, busy)}
                  </div>
                </td>

                <td>
                  <div className="scheduled-cell-stack">
                    {renderLastRun(job, kind, running)}
                  </div>
                </td>

                <td>
                  <Switch
                    checked={job.enabled}
                    disabled={busy || (!job.enabled && !pluginAvailable)}
                    ariaLabel={t('启用定时任务：{{name}}', { name: job.name || job.id })}
                    onChange={(checked) => onToggle(job, checked)}
                  />
                </td>

                <td>
                  {renderActions(job, plugin, pluginAvailable, unavailableReason, running, busy, 'scheduled-actions')}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
