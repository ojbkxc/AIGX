/**
 * 定时任务页（`/scheduled-tasks`，A2A v3.7.4 `scheduled-jobs-page` 1:1）。
 *
 * 布局与交互照 A2A：
 * - 顶部 SegmentedControl 双 tab：定时任务（count）/ 任务插件（count）；右侧工具栏随 tab 切换
 *   （任务：搜索 + 插件筛选 + 新建任务；插件：搜索 + 安装任务插件 + 编写脚本任务[禁用+原因]）。
 * - 定时任务 tab：6 列表格（任务与状态 / 执行计划 / 网络代理 / 最近执行 / 启用 / 操作），
 *   行动作：运行/停止、配置、记录、复制、删除；运行中任务每 2s 轮询刷新。
 * - 任务插件 tab：状态分段（全部/已安装/官方商店/可更新）+ 插件卡片（新建任务/插件页查看）。
 * - 弹窗：配置与操作任务（双栏 + TaskDynamicForm + 按钮动作/结果）、运行记录（最近 50 条）、删除确认。
 * - 数据全部来自真实 `/api/task-plugins`、`/api/task-jobs*`；AIGX 没有的能力（任务代理、远端商店、
 *   在线编写脚本、系统通知通道）禁用并说明原因，不伪造数据。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router-dom';
import PageHeader from '../components/PageHeader';
import { useToast } from '../components/Toast';
import { Button } from '../components/ui';
import { submittedValues } from '../components/plugins/taskFormValues';
import {
  clearTaskJobRuns,
  createTaskJob,
  deleteTaskJob,
  duplicateTaskJob,
  getTaskJobsPayload,
  getTaskPluginsPayload,
  listTaskJobRuns,
  patchTaskJob,
  previewTaskCron,
  runTaskJob,
  stopTaskJob,
  triggerTaskJobAction,
  updateTaskJob,
  type TaskExecutionOutcome,
  type TaskJob,
  type TaskJobRun,
  type TaskPlugin,
  type TaskPluginAction,
  type TaskPluginsPayload,
} from '../api/taskPlugins';
import ScheduledJobConfigDialog, { type CronPreviewState } from './scheduled/ScheduledJobConfigDialog';
import ScheduledJobDeleteDialog from './scheduled/ScheduledJobDeleteDialog';
import ScheduledJobHistoryDialog from './scheduled/ScheduledJobHistoryDialog';
import ScheduledJobsTable from './scheduled/ScheduledJobsTable';
import ScheduledPluginsTab from './scheduled/ScheduledPluginsTab';
import {
  createDraftFromJob,
  createDraftFromPlugin,
  scheduleDraftFromTemplate,
  TASK_SCHEDULE_BYTES,
  errorMessageOf,
  filterScheduledJobs,
  formatTaskDateTime,
  jobInputFromDraft,
  parseScheduledTab,
  tabParams,
  type PluginStatusFilter,
  type ScheduledTab,
  type TaskJobDraft,
} from './scheduled/scheduledUtils';
import './scheduled/scheduledPage.css';

const EMPTY_PLUGINS: TaskPlugin[] = [];
const EMPTY_JOBS: TaskJob[] = [];

function failedOutcome(message: string): TaskExecutionOutcome {
  return {
    success: false,
    uncertain: false,
    durationMs: 0,
    output: '',
    error: message,
    message: null,
    level: 'error',
    qrText: null,
    qrImageDataUrl: null,
    imageDataUrl: null,
    statusPatch: null,
    patchForm: null,
    storageUpdated: false,
  };
}

export function ScheduledTasksPage(): JSX.Element {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const lang = i18n?.language;
  const [params, setParams] = useSearchParams();

  const activeTab = parseScheduledTab(params.get('tab'));
  const setActiveTab = useCallback((next: ScheduledTab) => {
    setParams((prev) => tabParams(prev, next), { replace: true });
  }, [setParams]);

  const [payload, setPayload] = useState<TaskPluginsPayload | null>(null);
  const [jobs, setJobs] = useState<TaskJob[]>(EMPTY_JOBS);
  const [proxySupported, setProxySupported] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyJobId, setBusyJobId] = useState('');

  const [search, setSearch] = useState('');
  const [pluginFilter, setPluginFilter] = useState('all');
  const [pluginQuery, setPluginQuery] = useState('');
  const [pluginStatus, setPluginStatus] = useState<PluginStatusFilter>('all');

  const [draft, setDraft] = useState<TaskJobDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [actionBusyId, setActionBusyId] = useState('');
  const [actionOutcome, setActionOutcome] = useState<TaskExecutionOutcome | null>(null);
  const [cronPreview, setCronPreview] = useState<CronPreviewState>({ ok: true, text: '' });

  const [historyJob, setHistoryJob] = useState<TaskJob | null>(null);
  const [runs, setRuns] = useState<TaskJobRun[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<TaskJob | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const load = useCallback(async () => {
    const [pluginsResult, jobsResult] = await Promise.allSettled([
      getTaskPluginsPayload(),
      getTaskJobsPayload(),
    ]);
    if (!mountedRef.current) return;
    let nextError: string | null = null;
    if (pluginsResult.status === 'fulfilled') {
      setPayload(pluginsResult.value);
    } else {
      nextError = errorMessageOf(pluginsResult.reason);
    }
    if (jobsResult.status === 'fulfilled') {
      setJobs(jobsResult.value.jobs);
      setProxySupported(jobsResult.value.proxySupported);
    } else if (!nextError) {
      nextError = errorMessageOf(jobsResult.reason);
    }
    setError(nextError);
    setLoaded(true);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const pluginList = payload?.plugins ?? EMPTY_PLUGINS;

  const pluginMap = useMemo(() => new Map(pluginList.map((item) => [item.id, item] as const)), [pluginList]);
  const enabledPlugins = useMemo(
    () => pluginList.filter((item) => item.enabled !== false),
    [pluginList],
  );
  const jobCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const job of jobs) map.set(job.pluginId, (map.get(job.pluginId) ?? 0) + 1);
    return map;
  }, [jobs]);
  const filteredJobs = useMemo(
    () => filterScheduledJobs(jobs, pluginMap, search, pluginFilter),
    [jobs, pluginMap, search, pluginFilter],
  );

  const hasRunning = jobs.some((job) => job.lastStatus === 'running');
  useEffect(() => {
    if (!hasRunning) return undefined;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && !document.hidden) void load();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [hasRunning, load]);

  // A2A `openCreateForPlugin`：`/scheduled-tasks?plugin=<id>` 预填新建草稿（插件页 rail 跳转用）。
  const pluginParam = params.get('plugin');
  const handledPluginRef = useRef<string | null>(null);
  useEffect(() => {
    if (!loaded || !pluginParam || handledPluginRef.current === pluginParam) return;
    handledPluginRef.current = pluginParam;
    const target = pluginList.find((item) => item.id === pluginParam && item.enabled !== false);
    if (target) {
      setActionOutcome(null);
      setDraft(createDraftFromPlugin(target));
    }
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('plugin');
      return next;
    }, { replace: true });
  }, [loaded, pluginParam, pluginList, setParams]);

  // A2A 同款 260ms 防抖的 cron 预览（POST /api/task-jobs/cron-preview）。
  const draftCron = draft?.cronExpression;
  const draftTimezone = draft?.timezone;
  useEffect(() => {
    if (!draft) return undefined;
    const expr = (draftCron ?? '').trim();
    const tz = draftTimezone || 'Asia/Shanghai';
    if (!expr) {
      setCronPreview({ ok: false, text: t('请输入 5 段定时表达式') });
      return undefined;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const res = await previewTaskCron(expr, tz);
        if (cancelled) return;
        if (res.valid) {
          setCronPreview({
            ok: true,
            text: res.nextRunAt
              ? t('下次执行：{{time}}', { time: formatTaskDateTime(res.nextRunAt, lang) })
              : t('表达式有效'),
          });
        } else {
          setCronPreview({ ok: false, text: res.error || t('定时表达式格式有误') });
        }
      } catch (cause) {
        if (!cancelled) setCronPreview({ ok: false, text: errorMessageOf(cause) });
      }
    }, 260);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [draft, draftCron, draftTimezone, t, lang]);

  const openNewJob = () => {
    if (enabledPlugins.length === 0) {
      toast(t('请先在「任务插件」中安装或启用定时任务插件'), 'warning');
      setActiveTab('plugins');
      return;
    }
    setActionOutcome(null);
    setDraft(createDraftFromPlugin(enabledPlugins[0]));
  };

  const scheduleFileRef = useRef<HTMLInputElement>(null);
  const scheduleImportBusy = useRef(false);
  const importSchedule = async (file?: File) => {
    if (!file || scheduleImportBusy.current) return;
    if (file.size > TASK_SCHEDULE_BYTES) {
      toast(t('调度模板无效，或对应的任务插件未启用。'), 'error');
      return;
    }
    scheduleImportBusy.current = true;
    try {
      const imported = scheduleDraftFromTemplate(await file.text(), enabledPlugins);
      if (!mountedRef.current) return;
      if (!imported) {
        toast(t('调度模板无效，或对应的任务插件未启用。'), 'error');
        return;
      }
      setActiveTab('jobs');
      setActionOutcome(null);
      setDraft(current => current ?? imported);
    } catch {
      if (mountedRef.current) toast(t('调度模板无效，或对应的任务插件未启用。'), 'error');
    } finally {
      scheduleImportBusy.current = false;
    }
  };

  const openConfigure = (job: TaskJob) => {
    setActionOutcome(null);
    setDraft(createDraftFromJob(job, pluginMap.get(job.pluginId)));
  };

  const openCreateForPlugin = (plugin: TaskPlugin) => {
    setActiveTab('jobs');
    setActionOutcome(null);
    setDraft(createDraftFromPlugin(plugin));
  };

  const persistDraft = async (current: TaskJobDraft): Promise<TaskJob> => {
    const plugin = pluginMap.get(current.pluginId);
    const input = jobInputFromDraft(current, plugin);
    if (current.id) return updateTaskJob(current.id, input);
    return createTaskJob(input);
  };

  const handleSaveDraft = async () => {
    if (!draft) return;
    setSaving(true);
    try {
      await persistDraft(draft);
      toast(draft.id ? t('任务配置已保存') : t('已创建定时任务'), 'success');
      setDraft(null);
      if (activeTab !== 'jobs') setActiveTab('jobs');
      await load();
    } catch (cause) {
      toast(errorMessageOf(cause), 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleTriggerAction = async (action: TaskPluginAction) => {
    if (!draft) return;
    setActionBusyId(action.id);
    setActionOutcome(null);
    try {
      let current = draft;
      if (!current.id) {
        const saved = await persistDraft(current);
        current = createDraftFromJob(saved, pluginMap.get(saved.pluginId));
        setDraft(current);
        void load();
      }
      const fields = pluginMap.get(current.pluginId)?.fields ?? [];
      const res = await triggerTaskJobAction(
        current.id as string,
        action.id,
        submittedValues(fields, current.values),
      );
      setActionOutcome(res.outcome);
      setDraft((prev) => (prev ? {
        ...prev,
        values: res.outcome.patchForm ? { ...prev.values, ...res.outcome.patchForm } : prev.values,
        statusSummary: res.job?.statusSummary
          ?? (res.outcome.statusPatch ? { ...prev.statusSummary, ...res.outcome.statusPatch } : prev.statusSummary),
        savedSecrets: res.job?.savedSecrets ?? prev.savedSecrets,
      } : prev));
      await load();
    } catch (cause) {
      setActionOutcome(failedOutcome(errorMessageOf(cause)));
    } finally {
      setActionBusyId('');
    }
  };

  const runJobMutation = async (jobId: string, fn: () => Promise<void>) => {
    setBusyJobId(jobId);
    try {
      await fn();
    } catch (cause) {
      toast(errorMessageOf(cause), 'error');
    } finally {
      setBusyJobId('');
    }
  };

  const openHistory = async (job: TaskJob) => {
    setHistoryJob(job);
    setRunsLoading(true);
    try {
      const list = await listTaskJobRuns(job.id, 50);
      if (mountedRef.current) setRuns(list);
    } catch (cause) {
      toast(errorMessageOf(cause), 'error');
      if (mountedRef.current) setRuns([]);
    } finally {
      if (mountedRef.current) setRunsLoading(false);
    }
  };

  const handleRun = (job: TaskJob) => void runJobMutation(job.id, async () => {
    const res = await runTaskJob(job.id);
    toast(
      res.outcome.success
        ? (res.outcome.message || t('任务执行成功'))
        : (res.outcome.error || t('任务执行失败')),
      res.outcome.success ? 'success' : 'error',
    );
    await load();
  });

  const handleStop = (job: TaskJob) => void runJobMutation(job.id, async () => {
    await stopTaskJob(job.id);
    toast(t('已发出停止信号'), 'success');
    await load();
  });

  const handleToggle = (job: TaskJob, enabled: boolean) => void runJobMutation(job.id, async () => {
    await patchTaskJob(job.id, { enabled });
    await load();
  });

  const handleDuplicate = (job: TaskJob) => void runJobMutation(job.id, async () => {
    await duplicateTaskJob(job.id);
    toast(t('已复制任务配置（密钥与登录态未复制，请重新配置）'), 'success');
    await load();
  });

  const handleProxyChange = (job: TaskJob, proxyId: string) => void runJobMutation(job.id, async () => {
    await patchTaskJob(job.id, { proxyId });
    await load();
  });

  const confirmDelete = () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    void runJobMutation(target.id, async () => {
      await deleteTaskJob(target.id);
      toast(t('已删除任务「{{name}}」', { name: target.name }), 'success');
      await load();
    });
  };

  const handleClearRuns = async () => {
    if (!historyJob) return;
    try {
      await clearTaskJobRuns(historyJob.id);
      setRuns([]);
      toast(t('已清空运行记录'), 'success');
    } catch (cause) {
      toast(errorMessageOf(cause), 'error');
    }
  };

  const updatableCount = payload?.updates.length ?? 0;
  const draftPlugin = draft ? pluginMap.get(draft.pluginId) : undefined;

  const emptyJobHint = enabledPlugins.length > 0
    ? t('已安装 {{count}} 个定时任务插件，点击「新建任务」即可添加自动执行计划。', { count: enabledPlugins.length })
    : t('请先在「任务插件」中安装并启用定时任务插件，再创建任务。');

  return (
    <div className="scheduled-page" data-testid="scheduled-tasks-page" data-tab={activeTab}>
      <PageHeader
        title={t('定时任务')}
        subtitle={t('定时插件与任务实例分开管理：安装插件不会创建或运行任务，任务实例也不代表已成功执行。')}
        actions={(
          <Button variant="outline" size="sm" onClick={() => void load()}>{t('刷新')}</Button>
        )}
      />

      <div className="scheduled-toolbar">
        <div className="scheduled-toolbar-left">
          <div className="scheduled-seg" role="group" aria-label={t('定时任务视图切换')}>
            <button
              type="button"
              className="scheduled-seg-item"
              aria-pressed={activeTab === 'jobs'}
              onClick={() => setActiveTab('jobs')}
            >
              {t('定时任务')}
              {jobs.length > 0 ? <span className="scheduled-seg-count">{jobs.length}</span> : null}
            </button>
            <button
              type="button"
              className="scheduled-seg-item"
              aria-pressed={activeTab === 'plugins'}
              onClick={() => setActiveTab('plugins')}
            >
              {t('任务插件')}
              {pluginList.length > 0 ? <span className="scheduled-seg-count">{pluginList.length}</span> : null}
            </button>
          </div>
          {updatableCount > 0 ? (
            <button
              type="button"
              className="scheduled-update-badge"
              onClick={() => { setActiveTab('plugins'); setPluginStatus('updatable'); }}
            >
              {t('{{count}} 可更新', { count: updatableCount })}
            </button>
          ) : null}
        </div>

        <div className="scheduled-toolbar-right">
          {activeTab === 'jobs' ? (
            <>
              <input
                type="search"
                className="scheduled-search"
                value={search}
                placeholder={t('搜索任务名称或插件')}
                aria-label={t('搜索任务名称或插件')}
                onChange={(event) => setSearch(event.currentTarget.value)}
              />
              {pluginList.length > 0 ? (
                <select
                  className="scheduled-select"
                  aria-label={t('按插件筛选')}
                  value={pluginFilter}
                  onChange={(event) => setPluginFilter(event.currentTarget.value)}
                >
                  <option value="all">{t('全部插件')}</option>
                  {pluginList.map((item) => (
                    <option key={item.id} value={item.id}>{item.name}</option>
                  ))}
                </select>
              ) : null}
              <Button size="sm" onClick={openNewJob}>{t('新建任务')}</Button>
              <input ref={scheduleFileRef} type="file" accept=".json,application/json" hidden
                onChange={event => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  void importSchedule(file);
                }} />
              <Button size="sm" variant="outline" disabled={enabledPlugins.length === 0}
                onClick={() => scheduleFileRef.current?.click()}>{t('导入调度模板')}</Button>
            </>
          ) : (
            <>
              <input
                type="search"
                className="scheduled-search"
                value={pluginQuery}
                placeholder={t('搜索任务插件')}
                aria-label={t('搜索任务插件')}
                onChange={(event) => setPluginQuery(event.currentTarget.value)}
              />
              <Link className="btn btn-outline btn-sm" to="/plugins?rail=scheduled">{t('安装任务插件')}</Link>
              <Button
                size="sm"
                disabled
                title={t('AIGX 不支持在线编写脚本任务；任务插件需经插件中心审批安装')}
              >
                {t('编写脚本任务')}
              </Button>
            </>
          )}
        </div>
      </div>

      {error ? <div className="scheduled-alert" role="alert">{error}</div> : null}

      {activeTab === 'jobs' ? (
        !loaded ? (
          <div className="scheduled-loading" role="status">{t('正在加载定时任务…')}</div>
        ) : filteredJobs.length === 0 ? (
          <div className="scheduled-empty" role="status" data-testid="scheduled-jobs-empty">
            <div className="scheduled-empty-title">
              {jobs.length === 0 ? t('还没有定时任务') : t('没有匹配的任务')}
            </div>
            <div className="scheduled-empty-desc">
              {jobs.length === 0 ? emptyJobHint : t('调整搜索词或插件筛选后再查看。')}
            </div>
            <div className="scheduled-empty-actions">
              {jobs.length === 0 ? (
                <>
                  {enabledPlugins.length > 0 ? (
                    <Button size="sm" onClick={openNewJob}>{t('新建任务')}</Button>
                  ) : (
                    <Button size="sm" onClick={() => setActiveTab('plugins')}>{t('查看任务插件')}</Button>
                  )}
                  <Link className="btn btn-outline btn-sm" to="/plugins?rail=scheduled">{t('安装任务插件')}</Link>
                </>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => { setSearch(''); setPluginFilter('all'); }}
                >
                  {t('清除筛选')}
                </Button>
              )}
            </div>
          </div>
        ) : (
          <ScheduledJobsTable
            jobs={filteredJobs}
            pluginMap={pluginMap}
            proxySupported={proxySupported}
            busyJobId={busyJobId}
            onToggle={handleToggle}
            onRun={handleRun}
            onStop={handleStop}
            onConfigure={openConfigure}
            onHistory={(job) => void openHistory(job)}
            onDuplicate={handleDuplicate}
            onDelete={setDeleteTarget}
            onProxyChange={handleProxyChange}
          />
        )
      ) : (
        <ScheduledPluginsTab
          plugins={pluginList}
          payload={payload}
          status={pluginStatus}
          onStatusChange={setPluginStatus}
          query={pluginQuery}
          jobCounts={jobCounts}
          onCreateJob={openCreateForPlugin}
          onViewJobs={pluginId => { setSearch(''); setPluginFilter(pluginId); setActiveTab('jobs'); }}
          onRefresh={() => void load()}
        />
      )}

      <ScheduledJobConfigDialog
        draft={draft}
        draftPlugin={draftPlugin}
        enabledPlugins={enabledPlugins}
        proxySupported={proxySupported}
        cronPreview={cronPreview}
        saving={saving}
        actionBusyId={actionBusyId}
        actionOutcome={actionOutcome}
        onChangeDraft={(updater) => setDraft((prev) => (prev ? updater(prev) : prev))}
        onSelectPlugin={(pluginId) => {
          const next = pluginMap.get(pluginId);
          if (next) {
            setActionOutcome(null);
            setDraft(createDraftFromPlugin(next));
          }
        }}
        onTriggerAction={handleTriggerAction}
        onSave={() => void handleSaveDraft()}
        onClose={() => setDraft(null)}
      />

      <ScheduledJobHistoryDialog
        job={historyJob}
        runs={runs}
        loading={runsLoading}
        onClose={() => setHistoryJob(null)}
        onRefresh={() => { if (historyJob) void openHistory(historyJob); }}
        onClear={() => void handleClearRuns()}
      />

      <ScheduledJobDeleteDialog
        target={deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onConfirm={confirmDelete}
      />
    </div>
  );
}

export default ScheduledTasksPage;
