import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { listPluginInstalls, type PluginInstall } from '../api/pluginCenter';
import {
  clearTaskJobRuns,
  createTaskJob,
  deleteTaskJob,
  listTaskJobRuns,
  listTaskJobs,
  listTaskPlugins,
  runTaskJob,
  setTaskJobEnabled,
  triggerTaskJobAction,
  updateTaskJob,
  type TaskJob,
  type TaskJobRun,
  type TaskPlugin,
} from '../api/taskPlugins';
import { Button, Card, SkeletonList } from '../components/ui';
import TaskInstanceWorkspace, {
  type Creation,
  type Gateway,
  type HistoryStatus,
  type Instance,
} from '../components/plugins/TaskInstanceWorkspace';
import {
  draftValuesFromJob,
  isSecretField,
  submittedClearSecrets,
  submittedValues,
  type TaskFormManifest,
} from '../components/plugins/taskFormValues';
import { MAINTENANCE_SETTINGS_PATH } from '../lib/settings-navigation';
import { PLUGIN_PAGES } from '../lib/pluginStatus';

const RUN_HISTORY_LIMIT = 30;

type InstallsState = { kind: 'loading' | 'error' | 'unavailable' } | { kind: 'ready'; installs: PluginInstall[] };
type TasksState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'unavailable' }
  | { kind: 'ready'; plugins: TaskPlugin[]; jobs: TaskJob[]; runs: Record<string, TaskJobRun[] | null> };

function isoFromMs(ms: number | null | undefined): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return undefined;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function manifestOf(plugin: TaskPlugin | undefined): TaskFormManifest | undefined {
  if (!plugin) return undefined;
  return {
    sourceKey: JSON.stringify([plugin.id, plugin.version, plugin.archiveSha256, plugin.moduleSha256]),
    fields: plugin.fields, actions: plugin.actions, statusFields: plugin.statusFields,
  };
}

function historyStatus(status: string): HistoryStatus {
  if (status === 'running') return 'running';
  if (status === 'success' || status === 'succeeded') return 'succeeded';
  if (status === 'uncertain') return 'uncertain';
  return 'failed';
}

function historyTrigger(trigger: string): 'manual' | 'schedule' | 'action' | undefined {
  return trigger === 'manual' || trigger === 'schedule' || trigger === 'action' ? trigger : undefined;
}

function historySummary(run: TaskJobRun): string | undefined {
  const text = (run.error ?? run.output ?? '').trim();
  if (!text) return undefined;
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}

function toInstance(job: TaskJob, runs: TaskJobRun[] | null, manifest?: TaskFormManifest): Instance {
  const stored = job.values ?? {};
  const secretMigrationKeys = (manifest?.fields ?? []).filter(field =>
    isSecretField(field) && !job.savedSecrets?.[field.key]
    && Object.prototype.hasOwnProperty.call(stored, field.key)
    && stored[field.key] != null && stored[field.key] !== '',
  ).map(field => field.key);
  const instance: Instance = {
    id: job.id,
    revision: String(job.updatedAt),
    name: job.name,
    enabled: job.enabled,
    draft: {
      cron: job.cronExpression,
      timezone: job.timezone,
      values: draftValuesFromJob(manifest?.fields ?? [], stored),
      clearSecrets: [],
    },
    savedSecrets: { ...(job.savedSecrets ?? {}) },
    secretMigrationKeys,
    statusSummary: { ...(job.statusSummary ?? {}) },
  };
  if (manifest) instance.manifest = manifest;
  const nextAt = job.enabled ? isoFromMs(job.nextRunAt) : undefined;
  if (nextAt) instance.nextAt = nextAt;
  if (runs !== null) {
    instance.historyRevision = runs.length
      ? `${runs.length}:${runs[0].id}:${runs[0].status}:${runs[0].finishedAt ?? 0}`
      : '0';
    instance.history = runs.map(run => ({
      id: String(run.id),
      status: historyStatus(run.status),
      trigger: historyTrigger(run.triggerType),
      startedAt: isoFromMs(run.startedAt),
      finishedAt: isoFromMs(run.finishedAt),
      durationMs: run.durationMs ?? undefined,
      summary: historySummary(run),
    }));
  }
  return instance;
}

async function loadTasks(signal?: AbortSignal): Promise<TasksState> {
  try {
    const [plugins, jobs] = await Promise.all([listTaskPlugins(signal), listTaskJobs(signal)]);
    const entries = await Promise.all(jobs.map(async job => {
      try {
        const runs = await listTaskJobRuns(job.id, RUN_HISTORY_LIMIT, signal);
        return [job.id, runs] as const;
      } catch (error) {
        if (signal?.aborted) throw error;
        return [job.id, null] as const;
      }
    }));
    return { kind: 'ready', plugins, jobs, runs: Object.fromEntries(entries) };
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    const status = typeof error === 'object' && error !== null && 'status' in error
      ? (error as { status?: number }).status
      : undefined;
    return status === 503 ? { kind: 'unavailable' } : { kind: 'error' };
  }
}

export default function PluginTasks(): JSX.Element {
  const { t } = useTranslation();
  const [installState, setInstallState] = useState<InstallsState>({ kind: 'loading' });
  const [taskState, setTaskState] = useState<TasksState>({ kind: 'loading' });
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setInstallState({ kind: 'loading' });
    setTaskState({ kind: 'loading' });
    listPluginInstalls(controller.signal).then(installs => {
      if (!controller.signal.aborted) setInstallState({ kind: 'ready', installs });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setInstallState({
        kind: error && typeof error === 'object' && 'status' in error && error.status === 503 ? 'unavailable' : 'error',
      });
    });
    loadTasks(controller.signal).then(state => {
      if (!controller.signal.aborted) setTaskState(state);
    }).catch(() => {});
    return () => controller.abort();
  }, [refresh]);

  const reloadTasks = useCallback(async () => {
    setTaskState(await loadTasks());
  }, []);

  const jobsById = useMemo(() => {
    const map = new Map<string, TaskJob>();
    if (taskState.kind === 'ready') for (const job of taskState.jobs) map.set(job.id, job);
    return map;
  }, [taskState]);

  const pluginsById = useMemo(() => {
    const map = new Map<string, TaskPlugin>();
    if (taskState.kind === 'ready') for (const plugin of taskState.plugins) map.set(plugin.id, plugin);
    return map;
  }, [taskState]);

  const instances = useMemo(() => {
    if (taskState.kind !== 'ready') return undefined;
    return taskState.jobs.map(job => toInstance(
      job,
      taskState.runs[job.id] ?? null,
      manifestOf(pluginsById.get(job.pluginId)),
    ));
  }, [taskState, pluginsById]);

  const gateway = useMemo<Gateway | undefined>(() => {
    if (taskState.kind !== 'ready') return undefined;
    const fieldsOf = (pluginId: string) => pluginsById.get(pluginId)?.fields ?? [];
    return {
      save: async action => {
        if (action.kind !== 'save') return;
        const job = jobsById.get(action.id);
        if (!job) throw new Error('Task job is no longer available');
        const fields = fieldsOf(job.pluginId);
        await updateTaskJob(action.id, {
          pluginId: job.pluginId,
          name: job.name,
          cronExpression: action.draft.cron,
          timezone: action.draft.timezone,
          timeoutSeconds: job.timeoutSeconds,
          enabled: job.enabled,
          values: submittedValues(fields, action.draft.values),
          clearSecrets: submittedClearSecrets(fields, action.draft.clearSecrets),
        });
        await reloadTasks();
      },
      run: async action => {
        const result = await runTaskJob(action.id);
        await reloadTasks();
        return result.outcome;
      },
      action: async trigger => {
        const job = jobsById.get(trigger.id);
        if (!job) throw new Error('Task job is no longer available');
        const result = await triggerTaskJobAction(
          trigger.id,
          trigger.actionId,
          submittedValues(fieldsOf(job.pluginId), trigger.values),
        );
        await reloadTasks();
        return result.outcome;
      },
      enable: async action => { await setTaskJobEnabled(action.id, true); await reloadTasks(); },
      disable: async action => { await setTaskJobEnabled(action.id, false); await reloadTasks(); },
      delete: async action => { await deleteTaskJob(action.id); await reloadTasks(); },
      clearHistory: async input => { await clearTaskJobRuns(input.id); await reloadTasks(); },
    };
  }, [taskState, jobsById, pluginsById, reloadTasks]);

  const creation = useMemo<Creation | undefined>(() => {
    if (taskState.kind !== 'ready') return undefined;
    const plugins = taskState.plugins;
    return {
      approved: plugins.map(plugin => {
        const manifest = manifestOf(plugin);
        return manifest
          ? { pluginId: plugin.id, version: plugin.version, manifest }
          : { pluginId: plugin.id, version: plugin.version };
      }),
      submit: async draft => {
        const plugin = plugins.find(item => item.id === draft.pluginId && item.version === draft.version);
        if (!plugin) throw new Error('Task plugin is no longer available');
        const name = (plugin.name || draft.pluginId).trim().slice(0, 100) || draft.pluginId;
        await createTaskJob({
          pluginId: draft.pluginId,
          name,
          cronExpression: draft.cron,
          timezone: draft.timezone,
          timeoutSeconds: plugin.defaultTimeout,
          enabled: false,
          values: submittedValues(plugin.fields, draft.values),
        });
        await reloadTasks();
      },
    };
  }, [taskState, reloadTasks]);

  const versions = installState.kind === 'ready' ? installState.installs.flatMap(install =>
    Object.values(install.versions).filter(record => record.category === 'scheduled_task').map(record => ({ install, record }))) : [];
  const taskPlugins = taskState.kind === 'ready' ? taskState.plugins : [];

  return <div className="plugin-jobs space-y-4">
    <header className="page-header">
      <div>
        <h1>{t('插件定时任务')}</h1>
        <p>{t('定时插件与任务实例分开管理。安装插件不会创建或运行任务。')}</p>
      </div>
      <Link to={PLUGIN_PAGES.overview}>{t('返回插件总览')}</Link>
    </header>
    <Card>
      <section className="space-y-3" aria-labelledby="plugin-task-plugins-title">
        <h2 id="plugin-task-plugins-title">{t('定时任务插件')}</h2>
        <p>{t('只显示安装管理中的定时插件版本记录，不代表运行验收。')}</p>
        <div className="flex flex-wrap gap-2">
          <Link className="btn btn-primary btn-sm" to={PLUGIN_PAGES.scheduledCatalog}>{t('浏览定时插件目录')}</Link>
          <Button size="sm" variant="outline" disabled={installState.kind === 'loading'} onClick={() => setRefresh(value => value + 1)}>{t('刷新列表')}</Button>
        </div>
        {installState.kind === 'loading' && <SkeletonList rows={2} />}
        {installState.kind === 'unavailable' && <p role="status">{t('当前部署未开放定时插件安装记录。')}</p>}
        {installState.kind === 'error' && <p role="alert">{t('无法读取定时插件安装记录。')}</p>}
        {installState.kind === 'ready' && (versions.length === 0 ? <p>{t('暂无定时插件安装记录。')}</p> :
          <ul className="divide-y">{versions.map(({ install, record }) => <li className="flex flex-wrap gap-2 py-2 break-all" key={JSON.stringify([install.plugin_id, record.version])}>
            <strong>{install.plugin_id}</strong><code>{record.version}</code><span>{t('来源')}：{record.source_id}</span>
            <span>{install.state === 'uninstalled' ? t('已卸载') : !record.installed ? t('已批准，未安装') :
              install.state === 'enabled' && install.active_version === record.version ? t('已安装，配置已启用') : t('已安装，配置未启用')}</span>
          </li>)}</ul>)}
      </section>
    </Card>
    <Card>
      <section className="space-y-3" aria-labelledby="plugin-task-instances-title">
        <h2 id="plugin-task-instances-title">{t('任务实例')}</h2>
        {taskState.kind === 'loading' && <p role="status">{t('正在读取任务实例…')}</p>}
        {taskState.kind === 'unavailable' && <p role="status">{t('当前部署未开放定时任务实例接口。')}</p>}
        {taskState.kind === 'error' && <p role="alert">{t('无法读取任务实例。')}</p>}
        {taskState.kind === 'ready' && <>
          <div className="space-y-1">
            <h3>{t('可用任务插件')}</h3>
            {taskPlugins.length === 0 ? <p>{t('没有已启用的定时任务插件。')}</p> :
              <ul className="divide-y">{taskPlugins.map(plugin => <li className="flex flex-wrap gap-2 py-1 break-all" key={plugin.id}>
                <strong>{plugin.name}</strong><code>{plugin.id}</code><span>{plugin.version}</span>
                <span>{plugin.runtimeReady ? t('运行器已就绪') : t('运行器未就绪')}</span>
              </li>)}</ul>}
            {taskPlugins.some(plugin => !plugin.runtimeReady) &&
              <p role="status">{t('部分任务插件运行器未就绪，创建后可能无法执行。')}</p>}
          </div>
          <TaskInstanceWorkspace instances={instances} gateway={gateway} creation={creation} />
        </>}
        <p>{t('系统自动维护与上游签到使用各自的管理页。')}</p>
        <div className="flex flex-wrap gap-3">
          <Link to={MAINTENANCE_SETTINGS_PATH}>{t('自动维护')}</Link>
          <Link to={PLUGIN_PAGES.checkins}>{t('上游签到')}</Link>
        </div>
      </section>
    </Card>
  </div>;
}
