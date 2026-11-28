/**
 * 定时任务面板（任务实例 + 任务插件双 Tab）。
 *
 * 对齐 Agent2API v3.6.1 `islands/scheduled-jobs-page.tsx`：
 * - Tab「定时任务」：任务实例列表（Cron / 时区 / 超时 / 下次运行 / 上次状态 /
 *   耗时 / 错误）+ 新建 / 配置 / 立即运行 / 停止 / 复制 / 删除 / 运行记录；
 * - Tab「任务插件」：`TaskPluginPanel`（列表 / 安装 / 导入 / 导出 / 启停 / 通知授权）。
 *
 * 额外能力（本任务要求）：
 * - Cron 预览：配置弹窗内 260ms 防抖调用 `POST /api/task-jobs/cron-preview`；
 * - 编辑器试跑：配置弹窗「试跑（不保存）」调用 `POST /api/task-plugins/preview`，
 *   在沙箱内真实执行 onSchedule，回填 patchForm / status。
 *
 * 后端未就绪（404）时整块降级「后端未就绪」空态，不造假数据。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CalendarClock, Loader2, Pencil, Play, RefreshCw, Search, Square, Trash2 } from 'lucide-react';
import { api } from '../../../api';
import { useToast } from '../../Toast';
import ConfirmDialog, { type ConfirmState } from '../../ConfirmDialog';
import { Badge, Button, Card, EmptyState, Loading, Select, Switch } from '../../ui';
import TaskPluginPanel from './TaskPluginPanel';
import {
  TaskJobConfigDialog,
  TaskJobHistoryDrawer,
  type TaskJobDraft,
} from './TaskJobDialogs';
import {
  formatTaskDateTime,
  formatTaskDuration,
} from './task-shared';
import {
  defaultValuesForPlugin,
  type SandboxOutcome,
  type TaskActionDef,
  type TaskJob,
  type TaskJobRun,
  type TaskJobsPayload,
  type TaskPlugin,
  type TaskPluginsPayload,
  type TaskProxyOption,
} from '../../../types/task-plugins';
import './scheduled.css';

type TabKey = 'jobs' | 'plugins';

function createDraftFromPlugin(plugin: TaskPlugin): TaskJobDraft {
  return {
    id: null,
    pluginId: plugin.id,
    name: plugin.name,
    cronExpression: plugin.defaultCron || '0 9 * * *',
    timezone: plugin.defaultTimezone || 'Asia/Shanghai',
    timeoutSeconds: plugin.defaultTimeout || 60,
    proxyId: '',
    enabled: true,
    values: defaultValuesForPlugin(plugin),
    savedSecrets: {},
    clearSecrets: [],
    statusSummary: {},
  };
}

function createDraftFromJob(job: TaskJob, plugin?: TaskPlugin): TaskJobDraft {
  const base = plugin ? defaultValuesForPlugin(plugin) : {};
  return {
    id: job.id,
    pluginId: job.pluginId,
    name: job.name,
    cronExpression: job.cronExpression,
    timezone: job.timezone,
    timeoutSeconds: job.timeoutSeconds,
    proxyId: job.proxyId || '',
    enabled: job.enabled,
    values: { ...base, ...job.values },
    savedSecrets: { ...job.savedSecrets },
    clearSecrets: [],
    statusSummary: { ...job.statusSummary },
  };
}

/** 错误消息 → 是否「接口不存在」（用于后端未就绪降级） */
function isNotFound(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /404|not found|未实现/i.test(msg);
}

export default function TaskScheduledPane({
  /** 初始 Tab（插件页 rail 进入时默认 plugins） */
  initialTab = 'jobs',
  /** 自增计数器：父级点「导入」时打开导入弹窗 */
  importRequest = 0,
  /** 外部请求：直接为某插件新建任务（从插件卡片「建任务」） */
  createForPlugin,
}: {
  initialTab?: TabKey;
  importRequest?: number;
  createForPlugin?: string | null;
}): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();

  const [tab, setTab] = useState<TabKey>(initialTab);
  const [pluginsPayload, setPluginsPayload] = useState<TaskPluginsPayload | null>(null);
  const [jobsPayload, setJobsPayload] = useState<TaskJobsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [notReady, setNotReady] = useState(false);
  const [error, setError] = useState('');

  const [search, setSearch] = useState('');
  const [pluginFilter, setPluginFilter] = useState('all');
  const [busyJobId, setBusyJobId] = useState('');

  const [draft, setDraft] = useState<TaskJobDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [actionBusyId, setActionBusyId] = useState('');
  const [actionOutcome, setActionOutcome] = useState<SandboxOutcome | null>(null);
  const [cronPreview, setCronPreview] = useState<{ ok: boolean; text: string }>({ ok: true, text: '' });

  const [historyJob, setHistoryJob] = useState<TaskJob | null>(null);
  const [runs, setRuns] = useState<TaskJobRun[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);

  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [editorImportRequest, setEditorImportRequest] = useState(0);

  const mounted = useRef(true);
  const pendingCreatePlugin = useRef<string | null>(null);

  const plugins = useMemo(() => pluginsPayload?.plugins ?? [], [pluginsPayload]);
  const jobs = useMemo(() => jobsPayload?.jobs ?? [], [jobsPayload]);
  const proxies: TaskProxyOption[] = useMemo(
    () => jobsPayload?.proxies ?? [],
    [jobsPayload],
  );

  const pluginMap = useMemo(() => new Map(plugins.map((p) => [p.id, p])), [plugins]);
  const enabledPlugins = useMemo(() => plugins.filter((p) => p.enabled), [plugins]);
  const jobCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const job of jobs) map.set(job.pluginId, (map.get(job.pluginId) ?? 0) + 1);
    return map;
  }, [jobs]);

  const load = useCallback(async (): Promise<void> => {
    try {
      const [pluginsRes, jobsRes] = await Promise.all([
        api.listTaskPlugins(),
        api.listTaskJobs(),
      ]);
      if (!mounted.current) return;
      setPluginsPayload(pluginsRes?.data ?? { plugins: [], store: [], updates: [] });
      setJobsPayload(jobsRes?.data ?? { jobs: [], proxies: [] });
      setNotReady(false);
      setError('');
      setLoading(false);
      // 待处理：为某插件新建任务（数据到齐后再开）
      if (pendingCreatePlugin.current) {
        const targetId = pendingCreatePlugin.current;
        pendingCreatePlugin.current = null;
        const target = (pluginsRes?.data?.plugins ?? []).find(
          (p) => p.id === targetId && p.enabled,
        );
        if (target) {
          setActionOutcome(null);
          setDraft(createDraftFromPlugin(target));
        }
      }
    } catch (err) {
      if (!mounted.current) return;
      setLoading(false);
      if (isNotFound(err)) {
        setNotReady(true);
        setError('');
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  // 有运行中的任务时每 2s 轮询（对齐上游）
  const hasRunning = jobs.some((job) => job.lastStatus === 'running');
  useEffect(() => {
    if (!hasRunning) return undefined;
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [hasRunning, load]);

  // 外部请求：为指定插件新建任务
  useEffect(() => {
    if (!createForPlugin) return;
    setTab('jobs');
    const found = plugins.find((p) => p.id === createForPlugin && p.enabled);
    if (found) {
      setActionOutcome(null);
      setDraft(createDraftFromPlugin(found));
    } else {
      pendingCreatePlugin.current = createForPlugin;
      void load();
    }
    // 只在 createForPlugin 变化时触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createForPlugin]);

  // Cron 预览：草稿变化时 260ms 防抖
  useEffect(() => {
    if (!draft) return undefined;
    const expr = draft.cronExpression.trim();
    const tz = draft.timezone || 'Asia/Shanghai';
    if (!expr) {
      setCronPreview({ ok: false, text: t('请输入 5 段定时表达式') });
      return undefined;
    }
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.previewTaskCron(expr, tz);
        const data = res?.data;
        if (data?.valid) {
          setCronPreview({
            ok: true,
            text: data.nextRunAt
              ? t('下次执行：{{time}}', { time: formatTaskDateTime(data.nextRunAt) })
              : t('表达式有效'),
          });
        } else {
          setCronPreview({ ok: false, text: data?.error || t('定时表达式格式有误') });
        }
      } catch (err) {
        setCronPreview({ ok: false, text: err instanceof Error ? err.message : String(err) });
      }
    }, 260);
    return () => window.clearTimeout(timer);
    // 仅依赖 cron / tz
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft?.cronExpression, draft?.timezone]);

  const filteredJobs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return jobs.filter((job) => {
      if (pluginFilter !== 'all' && job.pluginId !== pluginFilter) return false;
      if (!q) return true;
      const plugin = pluginMap.get(job.pluginId);
      return `${job.name} ${plugin?.name || job.pluginId} ${job.cronExpression}`
        .toLowerCase()
        .includes(q);
    });
  }, [jobs, pluginFilter, search, pluginMap]);

  const openNewJob = (): void => {
    if (enabledPlugins.length === 0) {
      addToast(t('请先在「任务插件」中安装或启用定时任务插件'), 'warning');
      setTab('plugins');
      return;
    }
    setActionOutcome(null);
    setDraft(createDraftFromPlugin(enabledPlugins[0]));
  };

  const persistDraft = async (current: TaskJobDraft): Promise<TaskJob> => {
    const input = {
      pluginId: current.pluginId,
      name: current.name.trim() || pluginMap.get(current.pluginId)?.name || t('未命名任务'),
      cronExpression: current.cronExpression.trim(),
      timezone: current.timezone,
      timeoutSeconds: Number(current.timeoutSeconds) || 60,
      proxyId: current.proxyId,
      enabled: current.enabled,
      values: current.values,
      clearSecrets: current.clearSecrets,
    };
    const res = current.id
      ? await api.updateTaskJob(current.id, input)
      : await api.createTaskJob(input);
    const job = res?.data?.job;
    if (!job) throw new Error(t('保存任务失败'));
    return job;
  };

  const handleSaveDraft = async (): Promise<void> => {
    if (!draft) return;
    setSaving(true);
    try {
      await persistDraft(draft);
      addToast(draft.id ? t('任务配置已保存') : t('已创建定时任务'), 'success');
      setDraft(null);
      setTab('jobs');
      await load();
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setSaving(false);
    }
  };

  /** 编辑器试跑：调用 preview（沙箱内执行，不外发通知），不落库 */
  const handlePreview = async (): Promise<void> => {
    if (!draft) return;
    const plugin = pluginMap.get(draft.pluginId);
    if (!plugin) {
      addToast(t('该任务关联的插件未安装'), 'error');
      return;
    }
    setActionBusyId('__preview__');
    setActionOutcome(null);
    try {
      const res = await api.previewTaskPlugin({
        plugin,
        values: draft.values,
        proxyId: draft.proxyId,
      });
      const outcome = res?.data?.outcome;
      if (outcome) {
        setActionOutcome(outcome);
        setDraft((prev) =>
          prev
            ? {
                ...prev,
                values: outcome.patchForm ? { ...prev.values, ...outcome.patchForm } : prev.values,
                statusSummary: outcome.statusPatch
                  ? { ...prev.statusSummary, ...outcome.statusPatch }
                  : prev.statusSummary,
              }
            : prev,
        );
      }
    } catch (err) {
      setActionOutcome({
        success: false,
        durationMs: 0,
        output: '',
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setActionBusyId('');
    }
  };

  /** 自定义按钮：已保存任务走 /action；未保存先落库再执行（对齐上游） */
  const handleTriggerAction = async (action: TaskActionDef): Promise<void> => {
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
      const res = await api.triggerTaskJobAction(current.id as string, {
        actionId: action.id,
        values: current.values,
        proxyId: current.proxyId,
      });
      const outcome = res?.data?.outcome ?? null;
      if (outcome) {
        setActionOutcome(outcome);
        setDraft((prev) =>
          prev
            ? {
                ...prev,
                values: outcome.patchForm ? { ...prev.values, ...outcome.patchForm } : prev.values,
                statusSummary:
                  res?.data?.job?.statusSummary ??
                  (outcome.statusPatch
                    ? { ...prev.statusSummary, ...outcome.statusPatch }
                    : prev.statusSummary),
                savedSecrets: res?.data?.job?.savedSecrets ?? prev.savedSecrets,
              }
            : prev,
        );
      }
      await load();
    } catch (err) {
      setActionOutcome({
        success: false,
        durationMs: 0,
        output: '',
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setActionBusyId('');
    }
  };

  const runJobMutation = async (jobId: string, fn: () => Promise<void>): Promise<void> => {
    setBusyJobId(jobId);
    try {
      await fn();
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyJobId('');
    }
  };

  const handleRun = (job: TaskJob): void => {
    void runJobMutation(job.id, async () => {
      if (job.lastStatus === 'running') {
        await api.stopTaskJob(job.id);
        addToast(t('已发出停止信号'), 'success');
      } else {
        const res = await api.runTaskJobNow(job.id);
        const outcome = res?.data?.outcome;
        addToast(
          outcome?.success
            ? outcome.message || t('任务执行成功')
            : outcome?.error || t('任务执行失败'),
          outcome?.success ? 'success' : 'error',
        );
      }
      await load();
    });
  };

  const handleToggleEnabled = (job: TaskJob, enabled: boolean): void => {
    void runJobMutation(job.id, async () => {
      await api.patchTaskJob(job.id, { enabled });
      await load();
    });
  };

  const handleProxyChange = (job: TaskJob, proxyId: string): void => {
    void runJobMutation(job.id, async () => {
      await api.patchTaskJob(job.id, { proxyId });
      await load();
    });
  };

  const handleDuplicate = (job: TaskJob): void => {
    void runJobMutation(job.id, async () => {
      await api.duplicateTaskJob(job.id);
      addToast(t('已复制任务配置（密钥与登录态未复制，请重新配置）'), 'success');
      await load();
    });
  };

  const confirmDelete = (job: TaskJob): void => {
    setConfirmState({
      title: t('删除定时任务'),
      message: t(
        '确定删除任务「{{name}}」吗？它的加密参数、登录态缓存与运行日志都会一并清除，且无法恢复。',
        { name: job.name },
      ),
      confirmText: t('确认删除'),
      danger: true,
      onConfirm: async () => {
        await runJobMutation(job.id, async () => {
          await api.deleteTaskJob(job.id);
          addToast(t('已删除任务「{{name}}」', { name: job.name }), 'success');
          await load();
        });
      },
    });
  };

  const openHistory = async (job: TaskJob): Promise<void> => {
    setHistoryJob(job);
    setRunsLoading(true);
    try {
      const res = await api.listTaskJobRuns(job.id, 50);
      setRuns(res?.data?.runs ?? []);
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
      setRuns([]);
    } finally {
      setRunsLoading(false);
    }
  };

  const clearHistory = async (): Promise<void> => {
    if (!historyJob) return;
    try {
      await api.clearTaskJobRuns(historyJob.id);
      setRuns([]);
      addToast(t('已清空运行记录'), 'success');
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleTogglePluginNotify = async (plugin: TaskPlugin, notifyAllowed: boolean): Promise<void> => {
    try {
      await api.patchTaskPlugin(plugin.id, { notifyAllowed });
      await load();
      addToast(
        notifyAllowed ? t('已允许该插件发送系统通知') : t('已禁止该插件发送系统通知'),
        'success',
      );
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const draftPlugin = draft ? pluginMap.get(draft.pluginId) : undefined;
  const updatableCount = pluginsPayload?.updates?.length ?? 0;
  const storeUninstalledCount = (pluginsPayload?.store ?? []).filter((s) => !s.installed).length;

  if (notReady) {
    return (
      <EmptyState
        icon="🗓️"
        message={t('定时任务后端尚未就绪')}
        action={
          <p className="tpk-empty-hint">
            {t('定时任务插件接口返回 404，请升级 AIGX 后端（task-plugin-core）后重试。')}
          </p>
        }
      />
    );
  }

  return (
    <div>
      <div className="tpk-section-head">
        <div className="pl-seg" role="tablist" aria-label={t('定时任务视图切换')}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'jobs'}
            className={`pl-seg-btn${tab === 'jobs' ? ' is-active' : ''}`}
            onClick={() => setTab('jobs')}
          >
            {t('定时任务')}
            <em>{jobs.length}</em>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'plugins'}
            className={`pl-seg-btn${tab === 'plugins' ? ' is-active' : ''}`}
            onClick={() => setTab('plugins')}
          >
            {t('任务插件')}
            <em>{plugins.length}</em>
          </button>
        </div>

        <div className="tpk-actions">
          {tab === 'jobs' ? (
            <>
              <label className="tjops-search">
                <Search size={13} />
                <input
                  type="search"
                  className="form-input"
                  value={search}
                  placeholder={t('搜索任务名称或插件')}
                  aria-label={t('搜索任务名称或插件')}
                  onChange={(e) => setSearch(e.currentTarget.value)}
                />
              </label>
              {plugins.length > 0 ? (
                <Select
                  value={pluginFilter}
                  aria-label={t('全部插件')}
                  style={{ width: 150, fontSize: 12 }}
                  onChange={(e) => setPluginFilter(e.currentTarget.value)}
                >
                  <option value="all">{t('全部插件')}</option>
                  {plugins.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </Select>
              ) : null}
              <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
                <RefreshCw size={13} /> {t('刷新')}
              </Button>
              <Button size="sm" onClick={openNewJob}>
                <CalendarClock size={13} /> {t('新建任务')}
              </Button>
            </>
          ) : (
            <>
              {updatableCount > 0 ? (
                <Badge tone="warning">{t('{{count}} 可更新', { count: updatableCount })}</Badge>
              ) : null}
              <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
                <RefreshCw size={13} /> {t('刷新')}
              </Button>
              <Button size="sm" onClick={() => setEditorImportRequest((v) => v + 1)}>
                {t('导入脚本/包')}
              </Button>
            </>
          )}
        </div>
      </div>

      {error ? <div className="error-message">{error}</div> : null}

      {tab === 'plugins' ? (
        <TaskPluginPanel
          payload={pluginsPayload}
          loading={loading}
          jobCounts={jobCounts}
          importRequest={editorImportRequest + importRequest}
          onChanged={load}
          onCreateJob={(pluginId) => {
            setTab('jobs');
            const found = plugins.find((p) => p.id === pluginId && p.enabled);
            if (found) {
              setActionOutcome(null);
              setDraft(createDraftFromPlugin(found));
            }
          }}
        />
      ) : loading ? (
        <Loading text={t('正在加载定时任务…')} />
      ) : filteredJobs.length === 0 ? (
        <Card>
          <EmptyState
            icon="🗓️"
            message={jobs.length === 0 ? t('还没有定时任务') : t('没有匹配的任务')}
            action={
              jobs.length === 0 ? (
                <>
                  <p className="tpk-empty-hint">
                    {enabledPlugins.length > 0
                      ? t('已安装 {{count}} 个定时任务插件，点击「新建任务」即可添加自动执行计划。', {
                          count: enabledPlugins.length,
                        })
                      : storeUninstalledCount > 0
                        ? t('官方商店有 {{count}} 个可用任务插件，可在「任务插件」中一键安装。', {
                            count: storeUninstalledCount,
                          })
                        : t('可在「任务插件」中导入或安装任务插件，再新建定时任务。')}
                  </p>
                  <div className="tpk-actions" style={{ marginTop: 8 }}>
                    {enabledPlugins.length > 0 ? (
                      <Button size="sm" onClick={openNewJob}>
                        {t('新建任务')}
                      </Button>
                    ) : (
                      <Button size="sm" onClick={() => setTab('plugins')}>
                        {t('查看任务插件')}
                      </Button>
                    )}
                  </div>
                </>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setSearch('');
                    setPluginFilter('all');
                  }}
                >
                  {t('清除筛选')}
                </Button>
              )
            }
          />
        </Card>
      ) : (
        <div className="tjops-table-wrap">
          <table className="tjops-table">
            <thead>
              <tr>
                <th>{t('任务与状态')}</th>
                <th>{t('执行计划')}</th>
                <th>{t('网络代理')}</th>
                <th>{t('最近执行')}</th>
                <th className="tjops-center">{t('启用')}</th>
                <th style={{ textAlign: 'right' }}>{t('操作')}</th>
              </tr>
            </thead>
            <tbody>
              {filteredJobs.map((job) => {
                const plugin = pluginMap.get(job.pluginId);
                const pluginAvailable = Boolean(plugin && plugin.enabled);
                const running = job.lastStatus === 'running';
                const busy = busyJobId === job.id;
                const summaryEntries = Object.entries(job.statusSummary || {});
                return (
                  <tr key={job.id}>
                    <td style={{ maxWidth: 300 }}>
                      <div className="tjops-job-name">
                        <span>{job.name}</span>
                        <Badge tone="neutral">{plugin?.name || job.pluginId}</Badge>
                        {!plugin ? (
                          <Badge tone="warning">{t('插件未安装')}</Badge>
                        ) : !plugin.enabled ? (
                          <Badge tone="neutral">{t('插件已停用')}</Badge>
                        ) : null}
                      </div>
                      {summaryEntries.length > 0 ? (
                        <div className="tjops-summary">
                          {summaryEntries.map(([key, val]) => {
                            const def = plugin?.statusFields.find((item) => item.key === key);
                            return (
                              <Badge key={key} tone="neutral">
                                {def ? `${def.label}：${val}` : val}
                              </Badge>
                            );
                          })}
                        </div>
                      ) : null}
                    </td>
                    <td>
                      <code className="tjops-cron">{job.cronExpression}</code>
                      <span className="tjops-sub">{job.timezone} · {t('超时 {{s}} 秒', { s: job.timeoutSeconds })}</span>
                      <span className="tjops-sub">
                        {job.enabled && job.nextRunAt
                          ? t('下次：{{time}}', { time: formatTaskDateTime(job.nextRunAt) })
                          : t('未调度')}
                      </span>
                    </td>
                    <td style={{ width: 168 }}>
                      <Select
                        value={job.proxyId || '__direct__'}
                        disabled={busy}
                        aria-label={t('网络代理')}
                        style={{ fontSize: 12 }}
                        onChange={(e) => handleProxyChange(job, e.currentTarget.value === '__direct__' ? '' : e.currentTarget.value)}
                      >
                        <option value="__direct__">{t('直连（不使用代理）')}</option>
                        {proxies.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.name} ({item.protocol})
                          </option>
                        ))}
                      </Select>
                    </td>
                    <td>
                      <div className="tjops-last">
                        <div className="tjops-last-line">
                          {running ? (
                            <Badge tone="info">
                              <Loader2 size={11} className="pl-spin" /> {t('运行中')}
                            </Badge>
                          ) : job.lastStatus === 'success' ? (
                            <Badge tone="success">{t('成功')}</Badge>
                          ) : job.lastStatus === 'failed' ? (
                            <Badge tone="danger">{t('失败')}</Badge>
                          ) : (
                            <span className="tjops-sub">{t('尚未运行')}</span>
                          )}
                          {job.lastDurationMs !== null && !running ? (
                            <span className="tjops-sub">{formatTaskDuration(job.lastDurationMs)}</span>
                          ) : null}
                        </div>
                        {job.lastRunAt ? (
                          <span className="tjops-sub">{formatTaskDateTime(job.lastRunAt)}</span>
                        ) : null}
                        {job.lastStatus === 'failed' && job.lastError ? (
                          <span className="tjops-err" title={job.lastError}>
                            {job.lastError}
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td className="tjops-center">
                      <Switch
                        checked={job.enabled}
                        disabled={busy || (!job.enabled && !pluginAvailable)}
                        ariaLabel={t('启用定时任务')}
                        onChange={(next) => handleToggleEnabled(job, next)}
                      />
                    </td>
                    <td>
                      <div className="tjops-actions">
                        <Button
                          size="sm"
                          variant={running ? 'danger' : 'outline'}
                          disabled={busy || (!running && !pluginAvailable)}
                          onClick={() => handleRun(job)}
                        >
                          {running ? <Square size={11} /> : <Play size={11} />}
                          {running ? t('停止') : t('运行')}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!plugin}
                          onClick={() => {
                            setActionOutcome(null);
                            setDraft(createDraftFromJob(job, plugin));
                          }}
                        >
                          <Pencil size={11} /> {t('配置')}
                        </Button>
                        <Button size="sm" variant="secondary" onClick={() => void openHistory(job)}>
                          {t('记录')}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy || !pluginAvailable}
                          onClick={() => handleDuplicate(job)}
                        >
                          {t('复制')}
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={busy}
                          onClick={() => confirmDelete(job)}
                        >
                          <Trash2 size={11} />
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <TaskJobConfigDialog
        draft={draft}
        draftPlugin={draftPlugin}
        enabledPlugins={enabledPlugins}
        proxies={proxies}
        cronPreview={cronPreview}
        saving={saving}
        actionBusyId={actionBusyId}
        actionOutcome={actionOutcome}
        onChangeDraft={(updater) => setDraft((prev) => (prev ? updater(prev) : prev))}
        onSelectPlugin={(pluginId) => {
          const next = plugins.find((p) => p.id === pluginId);
          if (next) {
            setActionOutcome(null);
            setDraft(createDraftFromPlugin(next));
          }
        }}
        onEditPlugin={() => {
          // 插件编辑（可视化编辑器）不在本次范围：引导到任务插件 Tab
          addToast(t('请在「任务插件」中导出或重新导入以修改插件脚本'), 'warning');
        }}
        onTogglePluginNotify={(plugin, allowed) => void handleTogglePluginNotify(plugin, allowed)}
        onTriggerAction={handleTriggerAction}
        onSave={() => void handleSaveDraft()}
        onClose={() => setDraft(null)}
        onPreview={() => void handlePreview()}
      />

      <TaskJobHistoryDrawer
        job={historyJob}
        runs={runs}
        loading={runsLoading}
        onClose={() => setHistoryJob(null)}
        onRefresh={() => {
          if (historyJob) void openHistory(historyJob);
        }}
        onClear={() => void clearHistory()}
      />

      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
    </div>
  );
}
