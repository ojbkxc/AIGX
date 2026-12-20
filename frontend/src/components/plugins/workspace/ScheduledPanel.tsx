import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, SkeletonList } from '../../ui';
import { listTaskJobs, listTaskPlugins, type TaskJob, type TaskPlugin } from '../../../api/taskPlugins';
import { formatDateTime } from '../../../lib/format';
import {
  describeLoadFailure,
  failedResource,
  type Resource,
  type WorkspacePanelProps,
} from './types';

function statusTone(status: string | null): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'success' || status === 'succeeded') return 'success';
  if (status === 'running') return 'warning';
  if (status === 'failed' || status === 'error' || status === 'uncertain') return 'danger';
  return 'neutral';
}

export default function ScheduledPanel({ onOpenPanel }: WorkspacePanelProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const [plugins, setPlugins] = useState<Resource<TaskPlugin[]>>({ kind: 'loading' });
  const [jobs, setJobs] = useState<Resource<TaskJob[]>>({ kind: 'loading' });
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setPlugins({ kind: 'loading' });
    setJobs({ kind: 'loading' });
    listTaskPlugins(controller.signal).then(
      value => { if (active) setPlugins({ kind: 'ready', value }); },
      error => { if (active) setPlugins(failedResource(error) as Resource<TaskPlugin[]>); },
    );
    listTaskJobs(controller.signal).then(
      value => { if (active) setJobs({ kind: 'ready', value }); },
      error => { if (active) setJobs(failedResource(error) as Resource<TaskJob[]>); },
    );
    return () => { active = false; controller.abort(); };
  }, [reload]);

  const pluginList = plugins.kind === 'ready' ? plugins.value : [];
  const jobList = jobs.kind === 'ready' ? jobs.value : [];
  const readyCount = pluginList.filter(plugin => plugin.runtimeReady).length;
  const enabledCount = jobList.filter(job => job.enabled).length;
  const loading = plugins.kind === 'loading' && jobs.kind === 'loading';

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2>{t('定时任务')}</h2>
          <p className="form-hint">
            {t('任务插件与任务实例分开读取（GET /api/task-plugins、GET /api/task-jobs）。安装插件不会创建或运行任务，任务实例也不代表已成功执行。')}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => setReload(value => value + 1)}>{t('刷新')}</Button>
          <Button variant="outline" size="sm" onClick={() => onOpenPanel('installed')}>{t('已安装插件')}</Button>
        </div>
      </header>

      {loading && <SkeletonList rows={3} />}
      {plugins.kind === 'unavailable' && <p role="status">{t('当前部署未启用任务插件接口（503）。')}</p>}
      {plugins.kind === 'error' && <p role="alert">{t('任务插件：{{message}}', { message: describeLoadFailure(plugins.status, t) })}</p>}
      {jobs.kind === 'unavailable' && <p role="status">{t('当前部署未启用任务实例接口（503）。')}</p>}
      {jobs.kind === 'error' && <p role="alert">{t('任务实例：{{message}}', { message: describeLoadFailure(jobs.status, t) })}</p>}

      {(plugins.kind === 'ready' || jobs.kind === 'ready') && (
        <div className="flex flex-wrap gap-2" aria-label={t('定时任务汇总')}>
          <Badge tone="neutral">{t('任务插件 {{count}}', { count: pluginList.length })}</Badge>
          <Badge tone={plugins.kind === 'ready' && readyCount < pluginList.length ? 'warning' : 'success'}>
            {t('运行器已就绪 {{count}}', { count: readyCount })}
          </Badge>
          <Badge tone="info">{t('任务实例 {{count}}', { count: jobList.length })}</Badge>
          <Badge tone="neutral">{t('已启用实例 {{count}}', { count: enabledCount })}</Badge>
        </div>
      )}

      {plugins.kind === 'ready' && (
        <section className="space-y-2" aria-label={t('任务插件')}>
          <h2>{t('任务插件')}</h2>
          {pluginList.length === 0 ? <p>{t('没有已启用的定时任务插件。')}</p> : (
            <ul className="space-y-2">
              {pluginList.map(plugin => (
                <li key={plugin.id} className="card">
                  <div className="card-body flex flex-wrap items-center gap-2">
                    <strong>{plugin.name}</strong>
                    <code>{plugin.id}</code>
                    <Badge tone="neutral">v{plugin.version}</Badge>
                    <Badge tone={plugin.runtimeReady ? 'success' : 'warning'}>
                      {plugin.runtimeReady ? t('运行器已就绪') : t('运行器未就绪')}
                    </Badge>
                    {plugin.declaresNotify && <Badge tone="neutral">{t('声明通知')}</Badge>}
                    {plugin.declaresCaptcha && <Badge tone="neutral">{t('声明人机验证')}</Badge>}
                    <span className="form-hint">
                      {t('默认排程 {{cron}}（{{timezone}}）', { cron: plugin.defaultCron, timezone: plugin.defaultTimezone })}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <p className="form-hint">
            {t('AIGX 没有任务插件安装/更新/启停接口（无 /api/task-plugins/install-store 或 /import）；任务插件随定时任务插件安装记录提供。')}
          </p>
        </section>
      )}

      {jobs.kind === 'ready' && (
        <section className="space-y-2" aria-label={t('任务实例')}>
          <h2>{t('任务实例')}</h2>
          {jobList.length === 0 ? <p>{t('暂无任务实例。')}</p> : (
            <ul className="space-y-2">
              {jobList.map(job => (
                <li key={job.id} className="card">
                  <div className="card-body space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong>{job.name}</strong>
                      <Badge tone={job.enabled ? 'info' : 'neutral'}>{job.enabled ? t('已启用') : t('已停用')}</Badge>
                      {job.lastStatus && (
                        <Badge tone={statusTone(job.lastStatus)}>
                          {t('最近状态：{{status}}', { status: job.lastStatus })}
                        </Badge>
                      )}
                    </div>
                    <p className="form-hint">
                      <code>{job.pluginId}</code>
                      {' · '}
                      <code>{job.cronExpression}</code>
                      {' · '}
                      {job.timezone}
                    </p>
                    <p className="form-hint">
                      {t('下次运行：{{next}}', { next: formatDateTime(job.nextRunAt ?? undefined, i18n?.language) })}
                      {' · '}
                      {t('上次运行：{{last}}', { last: formatDateTime(job.lastRunAt ?? undefined, i18n?.language) })}
                      {job.lastDurationMs !== null && ` · ${job.lastDurationMs} ms`}
                    </p>
                    {job.lastError && <p role="alert" className="form-hint">{t('上次错误：')}{job.lastError}</p>}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <p className="form-hint">
            {t('创建、编辑、立即运行、停止、动作和运行记录在插件定时任务页管理。')}{' '}
            <a href="/plugin-tasks">{t('前往插件定时任务')}</a>
          </p>
        </section>
      )}
    </div>
  );
}
