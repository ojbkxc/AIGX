import PluginIcon from '../../../components/plugins/PluginIcon';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Badge, Button } from '../../../components/ui';
import { PLUGIN_PAGES } from '../../../lib/pluginStatus';
import {
  buildScheduledJobRows,
  buildScheduledPluginRows,
  countScheduled,
  filterScheduledJobs,
  filterScheduledPlugins,
  jobStatusTone,
  runtimeTone,
} from './managePanes';
import { ResourceStatus, Segmented } from './ManageShared';
import {
  exportTaskPlugin,
  exportTaskPluginZip,
  getTaskPluginsPayload,
  listTaskJobRuns,
  patchTaskJob,
  runTaskJob,
  stopTaskJob,
  type TaskJob,
  type TaskJobRun,
  type TaskPlugin,
  type TaskPluginDraft,
} from '../../../api/taskPlugins';
import { downloadBase64Zip, downloadTextFile } from '../../../api/pluginExtras';
import type { PluginSortKey, PluginViewMode } from '../docs';
import { useScheduledData } from './useManageData';
import './managePanes.css';

export type ScheduledPaneProps = {
  query?: string;
  view?: PluginViewMode;
  sort?: PluginSortKey;
  selecting?: boolean;
  selectedIds?: ReadonlySet<string>;
  onToggleSelect?: (entryId: string, checked: boolean) => void;
  reloadToken?: number;
  onRefresh?: () => void;
  onClearQuery?: () => void;
  onCountChange?: (count: number | null) => void;
  /** 有可更新版本的已安装任务插件数（rail 上 warning 点用）；接口未就绪时为 null。 */
  onUpdatableCountChange?: (count: number | null) => void;
  onOpenSources?: () => void;
  onCreatePlugin?: () => void;
};

const EMPTY_PLUGINS: TaskPlugin[] = [];
const EMPTY_JOBS: TaskJob[] = [];

/**
 * 插件页「定时任务」rail（A2A plugins-scheduled-pane 同构）：
 * 汇总 → 任务插件（runtimeReady + 关联实例数 + 草稿 + 导出 .js）→ 任务实例（cron/时区/下次·上次运行/最近状态）。
 * 数据全部来自 `/api/task-plugins` 与 `/api/task-jobs`；创建/编辑/运行在 `/scheduled-tasks` 页。
 */
export default function ScheduledPane({
  query,
  view = 'list',
  sort = 'default',
  selecting = false,
  selectedIds,
  onToggleSelect,
  reloadToken = 0,
  onRefresh,
  onClearQuery,
  onCountChange,
  onUpdatableCountChange,
  onOpenSources,
  onCreatePlugin,
}: ScheduledPaneProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const [reload, setReload] = useState(0);
  const { plugins, jobs, loading } = useScheduledData(reload + reloadToken);
  const [drafts, setDrafts] = useState<TaskPluginDraft[]>([]);
  const [updatableIds, setUpdatableIds] = useState<Set<string>>(() => new Set());
  const [runtime, setRuntime] = useState<'all' | 'ready' | 'not-ready' | 'draft'>('all');
  const [enabled, setEnabled] = useState<'all' | 'enabled' | 'disabled'>('all');
  const [jobBusy, setJobBusy] = useState<string | null>(null);
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [exportZipId, setExportZipId] = useState<string | null>(null);
  const [jobNotice, setJobNotice] = useState<{ tone: 'status' | 'alert'; text: string } | null>(null);
  const [openRunsId, setOpenRunsId] = useState<string | null>(null);
  const [visibleRuns, setVisibleRuns] = useState<TaskJobRun[]>([]);
  const [runsFailed, setRunsFailed] = useState(false);
  const [runsLoadingId, setRunsLoadingId] = useState<string | null>(null);
  const runsControllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runsControllerRef.current?.abort();
      runsControllerRef.current = null;
    };
  }, []);

  // Fail-safely read drafts & updates from the full payload (does not break tests that only mock listTaskPlugins).
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    getTaskPluginsPayload(controller.signal).then(
      (payload) => {
        if (!active) return;
        setDrafts(payload.drafts ?? []);
        const nextUpdates = new Set<string>();
        for (const u of payload.updates ?? []) {
          if (typeof u.id === 'string' && u.id) nextUpdates.add(u.id);
        }
        setUpdatableIds(nextUpdates);
      },
      () => {
        if (!active) return;
        setDrafts([]);
        setUpdatableIds(new Set());
      },
    );
    return () => { active = false; controller.abort(); };
  }, [reload, reloadToken]);

  const handleExportPlugin = (pluginId: string) => {
    if (exportingId) return;
    setExportingId(pluginId);
    setJobNotice(null);
    exportTaskPlugin(pluginId).then(
      (exported) => {
        if (!mountedRef.current) return;
        downloadTextFile(exported.filename || `${pluginId}.js`, exported.content);
        setJobNotice({ tone: 'status', text: t('已导出脚本：{{filename}}', { filename: exported.filename || `${pluginId}.js` }) });
      },
      () => {
        if (!mountedRef.current) return;
        setJobNotice({ tone: 'alert', text: t('导出任务脚本失败：{{id}}', { id: pluginId }) });
      },
    ).finally(() => { if (mountedRef.current) setExportingId(null); });
  };

  const handleExportPluginZip = (pluginId: string) => {
    if (exportZipId || exportingId) return;
    setExportZipId(pluginId);
    setJobNotice(null);
    exportTaskPluginZip(pluginId).then(
      (exported) => {
        if (!mountedRef.current) return;
        downloadBase64Zip(exported.filename || `${pluginId}.zip`, exported.zipBase64);
        setJobNotice({ tone: 'status', text: t('已导出插件包：{{filename}}', { filename: exported.filename || `${pluginId}.zip` }) });
      },
      (error: unknown) => {
        if (!mountedRef.current) return;
        const detail = error instanceof Error && error.message ? error.message : t('未知');
        setJobNotice({ tone: 'alert', text: t('导出插件包失败：{{detail}}', { detail }) });
      },
    ).finally(() => { if (mountedRef.current) setExportZipId(null); });
  };

  const handleRunJob = (job: TaskJob) => {
    if (jobBusy) return;
    setJobBusy(`run:${job.id}`);
    setJobNotice(null);
    runTaskJob(job.id).then(
      (res) => {
        if (!mountedRef.current) return;
        const label = res.outcome.uncertain
          ? 'uncertain'
          : res.outcome.success
            ? 'success'
            : (res.outcome.error || 'failed');
        setJobNotice({
          tone: res.outcome.success && !res.outcome.uncertain ? 'status' : 'alert',
          text: t('已执行任务「{{name}}」：{{status}}', { name: job.name, status: label }),
        });
        setReload((n) => n + 1);
      },
      () => {
        if (!mountedRef.current) return;
        setJobNotice({ tone: 'alert', text: t('执行任务失败：{{name}}', { name: job.name }) });
      },
    ).finally(() => { if (mountedRef.current) setJobBusy(null); });
  };

  const handleStopJob = (job: TaskJob) => {
    if (jobBusy) return;
    setJobBusy(`stop:${job.id}`);
    setJobNotice(null);
    stopTaskJob(job.id).then(
      () => {
        if (!mountedRef.current) return;
        setJobNotice({ tone: 'status', text: t('已请求停止任务：{{name}}', { name: job.name }) });
        setReload((n) => n + 1);
      },
      () => {
        if (!mountedRef.current) return;
        setJobNotice({ tone: 'alert', text: t('停止任务失败：{{name}}', { name: job.name }) });
      },
    ).finally(() => { if (mountedRef.current) setJobBusy(null); });
  };

  const handleToggleJob = (job: TaskJob) => {
    if (jobBusy) return;
    setJobBusy(`toggle:${job.id}`);
    setJobNotice(null);
    patchTaskJob(job.id, { enabled: !job.enabled }).then(
      () => {
        if (!mountedRef.current) return;
        setJobNotice({
          tone: 'status',
          text: job.enabled
            ? t('已停用任务：{{name}}', { name: job.name })
            : t('已启用任务：{{name}}', { name: job.name }),
        });
        setReload((n) => n + 1);
      },
      () => {
        if (!mountedRef.current) return;
        setJobNotice({ tone: 'alert', text: t('更新任务状态失败：{{name}}', { name: job.name }) });
      },
    ).finally(() => { if (mountedRef.current) setJobBusy(null); });
  };

  const readRuns = (job: TaskJob) => {
    runsControllerRef.current?.abort();
    const controller = new AbortController();
    runsControllerRef.current = controller;
    setOpenRunsId(job.id);
    setRunsLoadingId(job.id);
    setVisibleRuns([]);
    setRunsFailed(false);
    listTaskJobRuns(job.id, 10, controller.signal).then(
      (runs) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        if (runs.some((run) => run.jobId !== job.id)) setRunsFailed(true);
        else setVisibleRuns(runs);
      },
      () => {
        if (!mountedRef.current || controller.signal.aborted) return;
        setRunsFailed(true);
      },
    ).finally(() => {
      if (runsControllerRef.current === controller) runsControllerRef.current = null;
      if (mountedRef.current && !controller.signal.aborted) setRunsLoadingId(null);
    });
  };

  const handleToggleRuns = (job: TaskJob) => {
    if (openRunsId !== job.id) return readRuns(job);
    runsControllerRef.current?.abort();
    runsControllerRef.current = null;
    setOpenRunsId(null);
    setRunsLoadingId(null);
    setVisibleRuns([]);
    setRunsFailed(false);
  };

  useEffect(() => {
    if (!onCountChange) return;
    onCountChange(plugins.kind === 'ready' ? plugins.value.length : null);
  }, [onCountChange, plugins]);

  useEffect(() => {
    if (!onUpdatableCountChange) return;
    onUpdatableCountChange(updatableIds.size > 0 ? updatableIds.size : null);
  }, [onUpdatableCountChange, updatableIds]);

  const pluginList = plugins.kind === 'ready' ? plugins.value : EMPTY_PLUGINS;
  const jobList = jobs.kind === 'ready' ? jobs.value : EMPTY_JOBS;
  const counts = useMemo(() => countScheduled(pluginList, jobList), [pluginList, jobList]);

  const pluginRows = useMemo(() => {
    if (runtime === 'draft') return [];
    const base = filterScheduledPlugins(buildScheduledPluginRows(pluginList, jobList), { query, runtime });
    if (sort === 'name') {
      return [...base].sort((a, b) => a.name.localeCompare(b.name));
    }
    if (sort === 'installed-first') {
      return [...base].sort((a, b) => Number(b.runtimeReady) - Number(a.runtimeReady) || a.name.localeCompare(b.name));
    }
    return base;
  }, [pluginList, jobList, query, runtime, sort]);

  const draftRows = useMemo(() => {
    if (runtime === 'ready' || runtime === 'not-ready') return [];
    const kw = query?.trim().toLocaleLowerCase() ?? '';
    return drafts.filter((d) => !kw || [d.id, d.name, d.description, d.version].join(' ').toLocaleLowerCase().includes(kw));
  }, [drafts, query, runtime]);

  const jobRows = useMemo(
    () => filterScheduledJobs(buildScheduledJobRows(jobList, pluginList), { query, enabled }),
    [pluginList, jobList, query, enabled],
  );

  const hasQuery = Boolean(query?.trim());
  const pluginFiltered = runtime !== 'all' || hasQuery;
  const jobFiltered = enabled !== 'all' || hasQuery;

  const fmt = (ms: number | null) => (ms == null ? '—' : new Date(ms).toLocaleString(i18n?.language));

  return (
    <div className="manage-pane" data-testid="scheduled-pane" data-view={view}>
      <div className="manage-filters">
        <Segmented
          label={t('运行器状态')}
          value={runtime}
          onChange={setRuntime}
          options={[
            { value: 'all', label: t('全部') },
            { value: 'ready', label: t('运行器已就绪') },
            { value: 'not-ready', label: t('运行器未就绪') },
            ...(drafts.length > 0 ? [{ value: 'draft' as const, label: t('草稿'), count: drafts.length }] : []),
          ]}
        />
        <Segmented
          label={t('实例状态')}
          value={enabled}
          onChange={setEnabled}
          options={[
            { value: 'all', label: t('全部') },
            { value: 'enabled', label: t('已启用') },
            { value: 'disabled', label: t('已停用') },
          ]}
        />
        {!onRefresh && (
          <Button variant="outline" size="sm" onClick={() => setReload((n) => n + 1)}>
            {t('刷新')}
          </Button>
        )}
        {onOpenSources && (
          <Button variant="outline" size="sm" onClick={onOpenSources}>
            {t('管理自定义源')}
          </Button>
        )}
        {onCreatePlugin ? (
          <Button variant="primary" size="sm" onClick={onCreatePlugin}>
            {t('新建定时任务插件')}
          </Button>
        ) : (
          <Link className="btn btn-outline btn-sm" to="/scheduled-tasks">
            {t('管理任务实例')}
          </Link>
        )}
      </div>

      <div className="manage-summary" aria-label={t('定时任务汇总')}>
        <Badge tone="neutral">{t('任务插件 {{count}}', { count: counts.plugins })}</Badge>
        <Badge tone={counts.readyPlugins < counts.plugins ? 'warning' : 'success'}>
          {t('运行器已就绪 {{count}}', { count: counts.readyPlugins })}
        </Badge>
        {drafts.length > 0 && (
          <Badge tone="warning">{t('草稿 {{count}}', { count: drafts.length })}</Badge>
        )}
        <Badge tone="info">{t('任务实例 {{count}}', { count: counts.jobs })}</Badge>
        <Badge tone="neutral">{t('已启用实例 {{count}}', { count: counts.enabledJobs })}</Badge>
      </div>

      <section className="manage-section" aria-label={t('任务插件')}>
        <h3>{t('任务插件')}</h3>
        <ResourceStatus label={t('任务插件')} resource={plugins} />
        {plugins.kind === 'ready' && (pluginRows.length === 0 && draftRows.length === 0 ? (
          <div className="manage-empty" role="status">
            <p style={{ margin: '0 0 8px' }}>
              {pluginFiltered ? t('没有匹配当前筛选条件的定时任务插件。') : t('没有已启用的定时任务插件。')}
            </p>
            {pluginFiltered && (
              <Button variant="outline" size="sm" onClick={() => { setRuntime('all'); onClearQuery?.(); }}>
                {t('重置筛选')}
              </Button>
            )}
          </div>
        ) : (
          <ul className={view === 'cards' ? 'manage-grid' : 'manage-list'}>
            {pluginRows.map((row) => (
              <li key={row.key} className="manage-row">
                <div className="manage-row-head">
                  {selecting && onToggleSelect && (
                    <input
                      type="checkbox"
                      aria-label={t('选择 {{name}}', { name: row.name })}
                      checked={selectedIds?.has(row.id) ?? false}
                      onChange={(e) => onToggleSelect(row.id, e.target.checked)}
                    />
                  )}
                  <PluginIcon pluginId={row.id} label={row.name} family="scheduled_task" size={22} />
                  <strong>{row.name}</strong>
                  <code>{row.id}</code>
                  <Badge tone="neutral">v{row.version}</Badge>
                  <Badge tone={runtimeTone(row.runtimeReady)}>
                    {row.runtimeReady ? t('运行器已就绪') : t('运行器未就绪')}
                  </Badge>
                  {updatableIds.has(row.id) && <Badge tone="warning">{t('有更新')}</Badge>}
                  <Badge tone="neutral">{t('实例 {{count}}', { count: row.jobCount })}</Badge>
                </div>
                {row.description && <p className="manage-row-meta">{row.description}</p>}
                {row.domainsText && <p className="manage-row-meta">{t('适用域')}：{row.domainsText}</p>}
                <div className="manage-row-actions">
                  {/* A2A openCreateForPlugin 同口径：带插件 id 跳到定时任务页并预填新建草稿 */}
                  <Link
                    className="btn btn-outline btn-xs"
                    to={`/scheduled-tasks?plugin=${encodeURIComponent(row.id)}`}
                  >
                    {t('新建任务')}
                  </Link>
                  <Button
                    size="xs"
                    variant="ghost"
                    loading={exportingId === row.id}
                    disabled={exportZipId !== null || (exportingId !== null && exportingId !== row.id)}
                    onClick={() => handleExportPlugin(row.id)}
                  >
                    {t('导出 .js')}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    loading={exportZipId === row.id}
                    disabled={exportingId !== null || (exportZipId !== null && exportZipId !== row.id)}
                    onClick={() => handleExportPluginZip(row.id)}
                  >
                    {t('导出 ZIP')}
                  </Button>
                </div>
              </li>
            ))}
            {draftRows.map((draft) => (
              <li key={`draft:${draft.id}`} className="manage-row manage-row--draft">
                <div className="manage-row-head">
                  <PluginIcon pluginId={draft.id} label={draft.name || draft.id} family="scheduled_task" size={22} />
                  <strong>{draft.name || draft.id}</strong>
                  <code>{draft.id}</code>
                  {draft.version && <Badge tone="neutral">v{draft.version}</Badge>}
                  <Badge tone="warning">{t('草稿 · 未批准')}</Badge>
                </div>
                {draft.description && <p className="manage-row-meta">{draft.description}</p>}
                <div className="manage-row-actions">
                  <Link
                    className="btn btn-outline btn-xs"
                    to={`/scheduled-tasks?tab=plugins&draft=${encodeURIComponent(draft.id)}`}
                  >
                    {t('查看详情')}
                  </Link>
                  <Button
                    size="xs"
                    variant="ghost"
                    loading={exportingId === draft.id}
                    disabled={exportZipId !== null || (exportingId !== null && exportingId !== draft.id)}
                    onClick={() => handleExportPlugin(draft.id)}
                  >
                    {t('导出 .js')}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    loading={exportZipId === draft.id}
                    disabled={exportingId !== null || (exportZipId !== null && exportZipId !== draft.id)}
                    onClick={() => handleExportPluginZip(draft.id)}
                  >
                    {t('导出 ZIP')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ))}
      </section>

      <section className="manage-section" aria-label={t('任务实例')}>
        <h3>{t('任务实例')}</h3>
        {jobNotice && (
          <p role={jobNotice.tone} className={jobNotice.tone === 'alert' ? 'manage-row-alert' : 'manage-row-meta'}>
            {jobNotice.text}
          </p>
        )}
        <ResourceStatus label={t('任务实例')} resource={jobs} />
        {jobs.kind === 'ready' && (jobRows.length === 0 ? (
          <div className="manage-empty" role="status">
            <p style={{ margin: '0 0 8px' }}>
              {jobFiltered ? t('没有匹配当前筛选条件的任务实例。') : t('暂无任务实例。')}
            </p>
            {jobFiltered && (
              <Button variant="outline" size="sm" onClick={() => { setEnabled('all'); onClearQuery?.(); }}>
                {t('重置筛选')}
              </Button>
            )}
          </div>
        ) : (
          <ul className="manage-list">
            {jobRows.map(({ key, job, plugin }) => (
              <li key={key} className="manage-row">
                <div className="manage-row-head">
                  <PluginIcon pluginId={job.pluginId} label={plugin?.name ?? job.pluginId} family="scheduled_task" size={20} />
                  <strong>{job.name}</strong>
                  <Badge tone={job.enabled ? 'info' : 'neutral'}>{job.enabled ? t('已启用') : t('已停用')}</Badge>
                  {job.lastStatus && (
                    <Badge tone={jobStatusTone(job.lastStatus)}>
                      {t('最近状态：{{status}}', { status: job.lastStatus })}
                    </Badge>
                  )}
                  {!plugin && <Badge tone="warning">{t('插件未在列表')}</Badge>}
                </div>
                <p className="manage-row-meta">
                  <code>{plugin?.name ?? job.pluginId}</code>
                  {' · '}<code>{job.cronExpression}</code>
                  {' · '}{job.timezone}
                </p>
                <p className="manage-row-meta">
                  {t('下次运行：{{next}}', { next: fmt(job.nextRunAt) })}
                  {' · '}{t('上次运行：{{last}}', { last: fmt(job.lastRunAt) })}
                  {job.lastDurationMs != null && ` · ${job.lastDurationMs} ms`}
                </p>
                {job.lastError && <p className="manage-row-alert" role="alert">{t('上次错误：')}{job.lastError}</p>}
                <div className="manage-row-actions">
                  <Button
                    size="xs"
                    variant="outline"
                    loading={jobBusy === `run:${job.id}`}
                    disabled={jobBusy !== null && jobBusy !== `run:${job.id}`}
                    onClick={() => handleRunJob(job)}
                  >
                    {t('立即运行')}
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    loading={jobBusy === `stop:${job.id}`}
                    disabled={jobBusy !== null && jobBusy !== `stop:${job.id}`}
                    onClick={() => handleStopJob(job)}
                  >
                    {t('停止')}
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    loading={jobBusy === `toggle:${job.id}`}
                    disabled={jobBusy !== null && jobBusy !== `toggle:${job.id}`}
                    onClick={() => handleToggleJob(job)}
                  >
                    {job.enabled ? t('停用') : t('启用')}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => handleToggleRuns(job)}
                  >
                    {openRunsId === job.id ? t('收起记录') : t('运行记录')}
                  </Button>
                </div>
                {openRunsId === job.id && (
                  <div className="manage-row-meta" role="region" aria-label={t('运行记录')}>
                    <Button size="xs" variant="outline" disabled={runsLoadingId === job.id} onClick={() => readRuns(job)}>
                      {runsFailed ? t('重试') : t('刷新')}
                    </Button>
                    {runsLoadingId === job.id ? (
                      <span>{t('加载中…')}</span>
                    ) : runsFailed ? (
                      <span role="alert">{t('读取运行记录失败：{{name}}', { name: job.name })}</span>
                    ) : visibleRuns.length === 0 ? (
                      <span>{t('暂无运行记录。')}</span>
                    ) : (
                      <ul className="manage-list">
                        {visibleRuns.map((run) => (
                          <li key={run.id} className="manage-row-meta">
                            <Badge tone={jobStatusTone(run.status)}>{run.status}</Badge>
                            {' · '}{fmt(run.startedAt)}
                            {run.durationMs != null && ` · ${run.durationMs} ms`}
                            {run.error && <span className="manage-row-alert"> · {run.error}</span>}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        ))}
        <p className="manage-hint">
          {t('创建、编辑、立即运行、停止与运行记录在定时任务页管理。')}{' '}
          <Link to="/scheduled-tasks">{t('前往定时任务')}</Link>
          {' · '}<Link to={PLUGIN_PAGES.scheduledCatalog}>{t('浏览定时插件目录')}</Link>
        </p>
      </section>

      {loading && pluginRows.length === 0 && jobRows.length === 0 && <span className="manage-visually-hidden" role="status">{t('加载中…')}</span>}
    </div>
  );
}
