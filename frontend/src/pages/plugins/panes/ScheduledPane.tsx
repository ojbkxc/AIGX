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
  type PaneResults,
} from './managePanes';
import { ResourceStatus, Segmented } from './ManageShared';
import {
  exportTaskPlugin,
  exportTaskPluginZip,
  listTaskJobRuns,
  patchTaskJob,
  runTaskJob,
  stopTaskJob,
  type TaskJob,
  type TaskJobRun,
  type TaskPlugin,
  type TaskPluginsPayload,
} from '../../../api/taskPlugins';
import { downloadBase64Zip, downloadTextFile } from '../../../api/pluginExtras';
import type { PluginSortKey, PluginViewMode } from '../docs';
import { PluginNotesButton } from '../PluginsCards';
import type { PluginNotesValue } from '../PluginNotesDialog';
import { PluginUpdateControl } from '../PluginUpdateControl';
import { useScheduledData } from './useManageData';
import type { Resource } from '../resourceTypes';
import type { PluginRow } from '../mappers';
import './managePanes.css';

export type ScheduledStoreProps = {
  sharedTasks?: Resource<TaskPluginsPayload>;
  scheduledRows?: readonly PluginRow[];
  visibleTasks?: readonly PluginRow[];
  onPaneResults?: (results: PaneResults) => void;
  renderStore?: (rows: readonly PluginRow[]) => JSX.Element;
  onOpenDetail?: (row: PluginRow) => void;
  onOpenNotes?: (notes: PluginNotesValue) => void;
};

type InstallFilter = 'all' | 'installed' | 'missing' | 'updatable';
const NO_ROWS: readonly PluginRow[] = [];

export type ScheduledPaneProps = ScheduledStoreProps & {
  query?: string;
  view?: PluginViewMode;
  sort?: PluginSortKey;
  selecting?: boolean;
  selectedIds?: ReadonlySet<string>;
  onToggleSelect?: (entryId: string, checked: boolean) => void;
  reloadToken?: number;
  onRefresh?: () => void;
  onClearQuery?: () => void;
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
  sharedTasks,
  scheduledRows = NO_ROWS,
  visibleTasks = NO_ROWS,
  renderStore,
  onPaneResults,
  onOpenDetail,
  onOpenNotes,
  onOpenSources,
  onCreatePlugin,
}: ScheduledPaneProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const [reload, setReload] = useState(0);
  const { plugins, jobs, catalog, loading } = useScheduledData(reload + reloadToken, sharedTasks);
  const drafts = useMemo(() => catalog.kind === 'ready' ? catalog.value.drafts : [], [catalog]);
  const [status, setStatus] = useState<InstallFilter>('all');
  const [source, setSource] = useState('');
  const sources = useMemo(() => Array.from(new Set(scheduledRows.flatMap((row) => row.sourceName ? [row.sourceName] : []))), [scheduledRows]);
  const activeSource = sources.includes(source) ? source : '';
  const pluginList = plugins.kind === 'ready' ? plugins.value : EMPTY_PLUGINS;
  // The registry and task lists are independent reads. Do not put a newer
  // installation's controls or notes on a stale runner snapshot.
  const { installedById, staleIds } = useMemo(() => {
    const installedById = new Map(scheduledRows.filter((row) => row.installed === true)
      .map((row) => [row.entryId, row]));
    const staleIds = new Set<string>();
    const seen = new Set<string>();
    for (const plugin of pluginList) {
      const row = installedById.get(plugin.id);
      if (seen.has(plugin.id) || (row?.installRevision != null && (
        row.activeVersion !== plugin.version || !row.installedArchiveSha256
        || row.installedArchiveSha256 !== plugin.archiveSha256
        || (row.installState === 'enabled') !== (plugin.enabled !== false)
      ))) {
        staleIds.add(plugin.id);
        installedById.delete(plugin.id);
      }
      seen.add(plugin.id);
    }
    return { installedById, staleIds };
  }, [scheduledRows, pluginList]);
  const updatableIds = useMemo(() => {
    const ids = new Set(scheduledRows.filter((row) => row.updatable).map((row) => row.entryId));
    if (catalog.kind === 'ready') {
      for (const item of catalog.value.updates) if (item.id) ids.add(item.id);
    }
    for (const id of staleIds) ids.delete(id);
    return ids;
  }, [catalog, scheduledRows, staleIds]);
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

  const handleExportPlugin = (pluginId: string, version: string, draft: boolean) => {
    if (exportingId || exportZipId) return;
    const key = `${draft ? 'draft' : 'plugin'}:${pluginId}`;
    setExportingId(key);
    setJobNotice(null);
    exportTaskPlugin(pluginId, version, draft ? 'draft' : 'installed').then(
      (exported) => {
        if (!mountedRef.current) return;
        if (exported.version !== version || exported.draft !== draft) {
          setJobNotice({ tone: 'alert', text: t('导出任务脚本失败：{{id}}', { id: pluginId }) });
          return;
        }
        downloadTextFile(exported.filename || `${pluginId}.js`, exported.content);
        setJobNotice({ tone: 'status', text: t('已导出脚本：{{filename}}', { filename: exported.filename || `${pluginId}.js` }) });
      },
    ).catch(() => {
      if (!mountedRef.current) return;
      setJobNotice({ tone: 'alert', text: t('导出任务脚本失败：{{id}}', { id: pluginId }) });
    }).finally(() => { if (mountedRef.current) setExportingId(null); });
  };

  const handleExportPluginZip = async (pluginId: string, version: string, draft: boolean) => {
    if (exportZipId || exportingId) return;
    setExportZipId((draft ? 'draft:' : 'plugin:') + pluginId);
    setJobNotice(null);
    try {
      const exported = await exportTaskPluginZip(pluginId, version, undefined, draft ? 'draft' : 'installed');
      if (!mountedRef.current) return;
      if (exported.draft !== draft || exported.version !== version) {
        setJobNotice({ tone: 'alert', text: t('导出插件包失败。') });
        return;
      }
      downloadBase64Zip(exported.filename, exported.zipBase64, exported.size);
      setJobNotice({ tone: 'status', text: t('已导出插件包：{{filename}}', { filename: exported.filename }) });
    } catch (error) {
      if (!mountedRef.current) return;
      const detail = error instanceof Error && error.message ? error.message : t('未知');
      setJobNotice({ tone: 'alert', text: t('导出插件包失败：{{detail}}', { detail }) });
    } finally {
      if (mountedRef.current) setExportZipId(null);
    }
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

  const jobList = jobs.kind === 'ready' ? jobs.value : EMPTY_JOBS;
  const counts = useMemo(() => countScheduled(pluginList, jobList), [pluginList, jobList]);

  // A native install and a task runtime describe the same installed plugin, but a
  // catalog entry from another source must retain its own identity and actions.
  const runtimeIds = useMemo(() => new Set(pluginList.map((plugin) => plugin.id)), [pluginList]);
  const storeRows = useMemo(() => visibleTasks.filter((row) => {
    if (runtime !== 'all' || (activeSource && activeSource !== row.sourceName)) return false;
    if (row.installed === true && runtimeIds.has(row.entryId)) return false;
    if (status === 'installed') return row.installed === true;
    if (status === 'missing') return row.installed === false;
    if (status === 'updatable') return row.updatable;
    return true;
  }), [visibleTasks, runtime, activeSource, runtimeIds, status]);
  const pluginRows = useMemo(() => {
    if (runtime === 'draft' || status === 'missing') return [];
    const keyword = query?.trim().toLocaleLowerCase();
    const base = filterScheduledPlugins(buildScheduledPluginRows(pluginList, jobList), { runtime }).filter((row) => {
      const record = installedById.get(row.id);
      if (activeSource && record?.sourceName !== activeSource) return false;
      if (status === 'updatable' && !updatableIds.has(row.id)) return false;
      return !keyword || row.searchText.includes(keyword) || record?.searchText.includes(keyword);
    });
    if (sort === 'name') {
      return [...base].sort((a, b) => a.name.localeCompare(b.name));
    }
    if (sort === 'installed-first') {
      return [...base].sort((a, b) => Number(b.runtimeReady) - Number(a.runtimeReady) || a.name.localeCompare(b.name));
    }
    return base;
  }, [pluginList, jobList, query, runtime, sort, status, activeSource, installedById, updatableIds]);

  const draftRows = useMemo(() => {
    if (status !== 'all' || activeSource || runtime === 'ready' || runtime === 'not-ready') return [];
    const kw = query?.trim().toLocaleLowerCase() ?? '';
    return drafts.filter((d) => !kw || [d.id, d.name, d.description, d.version].join(' ').toLocaleLowerCase().includes(kw));
  }, [drafts, query, runtime, status, activeSource]);

  useEffect(() => {
    onPaneResults?.({
      rail: 'scheduled',
      count: pluginRows.length + storeRows.length,
      installedIds: new Set([
        ...pluginRows.flatMap((row) => installedById.has(row.id) ? [row.id] : []),
        ...storeRows.filter((row) => row.installed === true).map((row) => row.entryId),
      ]),
    });
  }, [onPaneResults, pluginRows, installedById, storeRows]);

  const jobRows = useMemo(
    () => filterScheduledJobs(buildScheduledJobRows(jobList, pluginList), { query, enabled }),
    [pluginList, jobList, query, enabled],
  );

  const hasQuery = Boolean(query?.trim());
  const pluginFiltered = runtime !== 'all' || status !== 'all' || !!activeSource || hasQuery;
  const jobFiltered = enabled !== 'all' || hasQuery;

  const fmt = (ms: number | null) => (ms == null ? '—' : new Date(ms).toLocaleString(i18n?.language));

  return (
    <div className="manage-pane" data-testid="scheduled-pane" data-view={view}>
      <div className="manage-filters">
        {renderStore && (
          <>
            <Segmented<InstallFilter>
              label={t('安装状态')}
              value={status}
              onChange={(value) => { setStatus(value); setRuntime('all'); }}
              options={[
                { value: 'all', label: t('全部') },
                { value: 'installed', label: t('已安装') },
                { value: 'missing', label: t('未安装') },
                { value: 'updatable', label: t('可更新') },
              ]}
            />
            {sources.length > 0 && (
              <select className="manage-source-select" aria-label={t('来源')} value={activeSource}
                onChange={(event) => { setSource(event.target.value); setRuntime('all'); }}>
                <option value="">{t('全部来源')}</option>
                {sources.map((id) => <option key={id} value={id}>{id === 'local' ? t('本地') : id}</option>)}
              </select>
            )}
          </>
        )}
        <Segmented<typeof runtime>
          label={t('运行器状态')}
          value={runtime}
          onChange={(value) => {
            setRuntime(value);
            if (value === 'draft') { setStatus('all'); setSource(''); }
            else if (value !== 'all' && status === 'missing') setStatus('installed');
          }}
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
        <Badge tone="neutral">{plugins.kind === 'ready' ? t('任务插件 {{count}}', { count: counts.plugins }) : t('任务插件') + ' —'}</Badge>
        <Badge tone={plugins.kind !== 'ready' ? 'neutral' : counts.readyPlugins < counts.plugins ? 'warning' : 'success'}>
          {plugins.kind === 'ready' ? t('运行器已就绪 {{count}}', { count: counts.readyPlugins }) : t('运行器已就绪') + ' —'}
        </Badge>
        {drafts.length > 0 && (
          <Badge tone="warning">{t('草稿 {{count}}', { count: drafts.length })}</Badge>
        )}
        <Badge tone="info">{jobs.kind === 'ready' ? t('任务实例 {{count}}', { count: counts.jobs }) : t('任务实例') + ' —'}</Badge>
        <Badge tone="neutral">{jobs.kind === 'ready' ? t('已启用实例 {{count}}', { count: counts.enabledJobs }) : t('已启用') + ' · ' + t('任务实例') + ' —'}</Badge>
      </div>

      <section className="manage-section" aria-label={t('任务插件')}>
        <h3>{t('任务插件')}</h3>
        <ResourceStatus label={t('任务插件')} resource={plugins} />
        {renderStore && storeRows.length > 0 && sort !== 'installed-first' && renderStore(storeRows)}
        {plugins.kind === 'ready' && (pluginRows.length === 0 && draftRows.length === 0 && storeRows.length === 0 ? (
          <div className="manage-empty" role="status">
            <p style={{ margin: '0 0 8px' }}>
              {pluginFiltered ? t('没有匹配当前筛选条件的定时任务插件。') : t('没有已启用的定时任务插件。')}
            </p>
            {pluginFiltered && (
              <Button variant="outline" size="sm" onClick={() => { setRuntime('all'); setStatus('all'); setSource(''); onClearQuery?.(); }}>
                {t('重置筛选')}
              </Button>
            )}
          </div>
        ) : (
          <ul className={view === 'cards' ? 'manage-grid' : 'manage-list'}>
            {pluginRows.map((row) => (
              <li key={row.key} className="manage-row">
                <div className="manage-row-head">
                  {selecting && onToggleSelect && installedById.get(row.id)?.installRevision != null && (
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
                  {row.enabled ? (
                    <Badge tone={runtimeTone(row.runtimeReady)}>
                      {row.runtimeReady ? t('运行器已就绪') : t('运行器未就绪')}
                    </Badge>
                  ) : <Badge tone="neutral">{t('已停用')}</Badge>}
                  {staleIds.has(row.id) && <Badge tone="warning">{t('安装状态未确认')}</Badge>}
                  {updatableIds.has(row.id) && <Badge tone="warning">{t('有更新')}</Badge>}
                  <Badge tone="neutral">{jobs.kind === 'ready' ? t('实例 {{count}}', { count: row.jobCount }) : t('任务实例') + ' —'}</Badge>
                </div>
                {row.description && <p className="manage-row-meta">{row.description}</p>}
                {row.domainsText && <p className="manage-row-meta">{t('适用域')}：{row.domainsText}</p>}
                <div className="manage-row-actions">
                  {row.enabled && !staleIds.has(row.id) && (
                    <Link className="btn btn-outline btn-xs" to={`/scheduled-tasks?plugin=${encodeURIComponent(row.id)}`}>
                      {t('新建任务')}
                    </Link>
                  )}
                  {installedById.get(row.id)?.installRevision != null && (
                    <>
                      <PluginUpdateControl row={installedById.get(row.id)!} />
                      <PluginNotesButton row={installedById.get(row.id)!} onOpen={onOpenNotes} />
                      {onOpenDetail && <Button size="xs" variant="outline" onClick={() => onOpenDetail(installedById.get(row.id)!)}>
                        {t('管理')}
                      </Button>}
                    </>
                  )}
                  <Button
                    size="xs"
                    variant="ghost"
                    loading={exportingId === `plugin:${row.id}`}
                    disabled={exportingId !== null || exportZipId !== null || staleIds.has(row.id)}
                    onClick={() => handleExportPlugin(row.id, row.version, false)}
                  >
                    {t('导出 .js')}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    loading={exportZipId === 'plugin:' + row.id}
                    disabled={exportingId !== null || exportZipId !== null || staleIds.has(row.id)}
                    onClick={() => void handleExportPluginZip(row.id, row.version, false)}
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
                    loading={exportingId === `draft:${draft.id}`}
                    disabled={exportingId !== null || exportZipId !== null}
                    onClick={() => handleExportPlugin(draft.id, draft.activeVersion, true)}
                  >
                    {t('导出 .js')}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    loading={exportZipId === 'draft:' + draft.id}
                    disabled={exportingId !== null || exportZipId !== null}
                    onClick={() => void handleExportPluginZip(draft.id, draft.activeVersion, true)}
                  >
                    {t('导出 ZIP')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ))}
        {renderStore && storeRows.length > 0 && sort === 'installed-first' && renderStore(storeRows)}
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
                  {!plugin && <Badge tone="warning">{plugins.kind === 'ready' ? t('插件未在列表') : t('未知')}</Badge>}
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
