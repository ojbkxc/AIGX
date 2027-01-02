/**
 * 定时任务页（`/scheduled-tasks`，A2A v3.7.4 `scheduled-jobs-page` 1:1）。
 *
 * 布局与交互照 A2A：
 * - 顶部 SegmentedControl 双 tab：定时任务（count）/ 任务插件（count）；右侧工具栏随 tab 切换
 *   （任务：搜索 + 插件筛选 + 新建任务；插件：搜索 + 安装任务插件 + 编写脚本任务）。
 * - 定时任务 tab：6 列表格（任务与状态 / 执行计划 / 网络代理 / 最近执行 / 启用 / 操作），
 *   行动作：运行/停止、配置、记录、复制、删除；运行中任务每 2s 轮询刷新。
 * - 任务插件 tab：状态分段（全部/已安装/官方商店/可更新）+ 插件卡片（新建任务/插件页查看）。
 * - 弹窗：配置与操作任务（双栏 + TaskDynamicForm + 按钮动作/结果）、运行记录（最近 50 条）、删除确认。
 * - 数据全部来自真实 `/api/task-plugins`、`/api/task-jobs*`；AIGX 没有的能力（任务网络代理池、远端商店、
 *   未审批脚本试跑、脚本内 ctx.notify 通知桥与交互式验证码桥）禁用并说明具体缺哪一环，不伪造数据。
 *   脚本编辑器三页签（可视化 / 信息与权限 / 脚本代码）在 `ScheduledScriptDialog` 内完成。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import PageHeader from '../components/PageHeader';
import { useToast } from '../components/Toast';
import { Button, Modal } from '../components/ui';
import { submittedValues } from '../components/plugins/taskFormValues';
import {
  activateTaskPluginDraftVersion,
  clearTaskJobRuns,
  createTaskJob,
  deleteTaskJob,
  deleteTaskPluginDraft,
  deleteTaskPluginDraftVersion,
  duplicateTaskJob,
  exportTaskJobTemplate,
  exportTaskPlugin,
  getTaskJobsPayload,
  getTaskPluginDraft,
  getTaskPluginsPayload,
  importTaskPluginDraft,
  listTaskJobRuns,
  parseTaskPluginScript,
  patchTaskJob,
  patchTaskPluginEnabled,
  previewTaskCron,
  previewTaskPlugin,
  runTaskJob,
  stopTaskJob,
  triggerTaskJobAction,
  updateTaskJob,
  updateTaskPluginDraft,
  validateTaskJobTemplate,
  type TaskExecutionOutcome,
  type TaskJob,
  type TaskJobRun,
  type TaskJobTemplate,
  type TaskPlugin,
  type TaskPluginAction,
  type TaskPluginDraft,
  type TaskPluginInstallState,
  type TaskPluginsPayload,
} from '../api/taskPlugins';
import ScheduledDraftVersionsDialog from './scheduled/ScheduledDraftVersionsDialog';
import ScheduledExportDialog, { type ExportDialogState } from './scheduled/ScheduledExportDialog';
import ScheduledJobConfigDialog, { type CronPreviewState } from './scheduled/ScheduledJobConfigDialog';
import ScheduledJobDeleteDialog from './scheduled/ScheduledJobDeleteDialog';
import ScheduledJobHistoryDialog from './scheduled/ScheduledJobHistoryDialog';
import ScheduledCaptchaPanel from './scheduled/ScheduledCaptchaPanel';
import ScheduledJobsTable from './scheduled/ScheduledJobsTable';
import ScheduledPluginsTab from './scheduled/ScheduledPluginsTab';
import ScheduledScriptDialog, { type ScriptEditorState } from './scheduled/ScheduledScriptDialog';
import { serializeTaskPluginFile, templateLoginCheckin } from './scheduled/scheduledScriptTemplates';
import {
  availabilityReason,
  createDraftFromJob,
  createDraftFromPlugin,
  createDraftFromTemplate,
  scheduleDraftFromTemplate,
  errorMessageOf,
  filterScheduledJobs,
  formatTaskDateTime,
  jobInputFromDraft,
  parseScheduledTab,
  tabParams,
  type JobStatusFilter,
  type PluginStatusFilter,
  type ScheduledTab,
  type TaskJobDraft,
} from './scheduled/scheduledUtils';
import './scheduled/scheduledPage.css';

const EMPTY_PLUGINS: TaskPlugin[] = [];
const EMPTY_JOBS: TaskJob[] = [];
const EMPTY_DRAFTS: TaskPluginDraft[] = [];
const EMPTY_INSTALLS: TaskPluginInstallState[] = [];

function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read file'));
    reader.readAsText(file);
  });
}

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
  const navigate = useNavigate();

  const activeTab = parseScheduledTab(params.get('tab'));
  const setActiveTab = useCallback((next: ScheduledTab) => {
    setParams((prev) => tabParams(prev, next), { replace: true });
  }, [setParams]);

  const [payload, setPayload] = useState<TaskPluginsPayload | null>(null);
  const [jobs, setJobs] = useState<TaskJob[]>(EMPTY_JOBS);
  const [proxySupported, setProxySupported] = useState(false);
  const [proxies, setProxies] = useState<{ id: string; name: string }[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyJobIds, setBusyJobIds] = useState<ReadonlySet<string>>(() => new Set());
  const setJobBusy = useCallback((jobId: string, busy: boolean) => {
    setBusyJobIds((prev) => {
      if (busy === prev.has(jobId)) return prev;
      const next = new Set(prev);
      if (busy) next.add(jobId);
      else next.delete(jobId);
      return next;
    });
  }, []);

  const [search, setSearch] = useState('');
  const [pluginFilter, setPluginFilter] = useState('all');
  const [jobStatusFilter, setJobStatusFilter] = useState<JobStatusFilter>('all');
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
  const [runsError, setRunsError] = useState<string | null>(null);
  const historyRead = useRef<{ jobId: string; controller: AbortController } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<TaskJob | null>(null);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);

  // 任务插件草稿：导入/编辑脚本、版本管理、导出、删除
  const [scriptEditor, setScriptEditor] = useState<ScriptEditorState | null>(null);
  const [scriptParsing, setScriptParsing] = useState(false);
  const [scriptParseError, setScriptParseError] = useState<string | null>(null);
  const [scriptParsed, setScriptParsed] = useState<TaskPlugin | null>(null);
  const [scriptSaving, setScriptSaving] = useState(false);
  const [versionsDraftId, setVersionsDraftId] = useState<string | null>(null);
  const [versionsBusy, setVersionsBusy] = useState(false);
  const [exportDialog, setExportDialog] = useState<ExportDialogState | null>(null);
  const [draftDeleteTarget, setDraftDeleteTarget] = useState<TaskPluginDraft | null>(null);
  const [busyDraftId, setBusyDraftId] = useState('');
  const [busyPluginId, setBusyPluginId] = useState('');
  const [templateBusy, setTemplateBusy] = useState(false);
  const [templateNotice, setTemplateNotice] = useState<string | null>(null);
  const templateInputRef = useRef<HTMLInputElement | null>(null);

  const tRef = useRef(t);
  tRef.current = t;
  const langRef = useRef(lang);
  langRef.current = lang;
  const formatError = useCallback(
    (cause: unknown) => errorMessageOf(cause, tRef.current('操作失败，请稍后重试。')),
    [],
  );

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      historyRead.current?.controller.abort();
      historyRead.current = null;
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
    };
  }, []);

  const load = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const seq = ++loadSeqRef.current;

    const [pluginsResult, jobsResult] = await Promise.allSettled([
      getTaskPluginsPayload(controller.signal),
      getTaskJobsPayload(controller.signal),
    ]);
    if (!mountedRef.current || controller.signal.aborted || seq !== loadSeqRef.current) return;
    loadAbortRef.current = null;
    let nextError: string | null = null;
    if (pluginsResult.status === 'fulfilled') {
      setPayload(pluginsResult.value);
    } else {
      nextError = formatError(pluginsResult.reason);
    }
    if (jobsResult.status === 'fulfilled') {
      setJobs(jobsResult.value.jobs);
      setProxySupported(jobsResult.value.proxySupported);
      setProxies(jobsResult.value.proxies);
    } else if (!nextError) {
      nextError = formatError(jobsResult.reason);
    }
    setError(nextError);
    setLoaded(true);
  }, [formatError]);

  useEffect(() => {
    void load();
  }, [load]);

  const pluginList = payload?.plugins ?? EMPTY_PLUGINS;
  const draftList = payload?.drafts ?? EMPTY_DRAFTS;
  const installList = payload?.installs ?? EMPTY_INSTALLS;
  const versionsDraft = useMemo(
    () => (versionsDraftId ? draftList.find((item) => item.id === versionsDraftId) ?? null : null),
    [draftList, versionsDraftId],
  );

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
    () => filterScheduledJobs(jobs, pluginMap, search, pluginFilter, jobStatusFilter),
    [jobs, pluginMap, search, pluginFilter, jobStatusFilter],
  );

  const refreshJobsOnly = useCallback(async () => {
    // 定时器和切回页面可能同时触发。后台读取让位于完整刷新，避免旧状态覆盖新结果。
    if (loadAbortRef.current) return;
    const controller = new AbortController();
    loadAbortRef.current = controller;
    try {
      const result = await getTaskJobsPayload(controller.signal);
      if (!mountedRef.current || controller.signal.aborted) return;
      setJobs(result.jobs);
      setProxySupported(result.proxySupported);
      setProxies(result.proxies);
    } catch {
      // 后台轮询失败保持既有列表，不打断用户当前操作
    } finally {
      if (loadAbortRef.current === controller) loadAbortRef.current = null;
    }
  }, []);

  const hasRunning = jobs.some((job) => job.lastStatus === 'running');
  useEffect(() => {
    if (!hasRunning) return undefined;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && !document.hidden) void refreshJobsOnly();
    }, 2000);
    const onVisibility = () => {
      if (!document.hidden) void refreshJobsOnly();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [hasRunning, refreshJobsOnly]);

  // A2A 同款 260ms 防抖的 cron 预览（POST /api/task-jobs/cron-preview）。
  const configOpen = draft !== null;
  const draftPluginId = draft?.pluginId;
  const draftCron = draft?.cronExpression;
  const draftTimezone = draft?.timezone;
  useEffect(() => {
    if (!configOpen) return undefined;
    const expr = (draftCron ?? '').trim();
    const tz = draftTimezone || 'Asia/Shanghai';
    if (!expr) {
      setCronPreview({ ok: false, text: tRef.current('请输入 5 段定时表达式') });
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
              ? tRef.current('下次执行：{{time}}', { time: formatTaskDateTime(res.nextRunAt, langRef.current) })
              : tRef.current('表达式有效'),
          });
        } else {
          setCronPreview({ ok: false, text: res.error || tRef.current('定时表达式格式有误') });
        }
      } catch (cause) {
        if (!cancelled) setCronPreview({ ok: false, text: formatError(cause) });
      }
    }, 260);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [configOpen, draftPluginId, draftCron, draftTimezone, formatError]);

  // 脚本编辑器打开时 300ms 防抖调用只读 `/api/task-plugins/parse` 预览头部校验。
  const editorOpen = scriptEditor !== null;
  const editorScript = scriptEditor?.script ?? '';
  useEffect(() => {
    if (!editorOpen) return undefined;
    if (!editorScript.trim()) {
      setScriptParsed(null);
      setScriptParseError(null);
      setScriptParsing(false);
      return undefined;
    }
    let cancelled = false;
    setScriptParsing(true);
    const timer = window.setTimeout(async () => {
      try {
        const res = await parseTaskPluginScript(editorScript);
        if (cancelled) return;
        setScriptParsed(res.plugin);
        setScriptParseError(null);
      } catch (cause) {
        if (cancelled) return;
        setScriptParsed(null);
        setScriptParseError(formatError(cause));
      } finally {
        if (!cancelled) setScriptParsing(false);
      }
    }, 300);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [editorOpen, editorScript, formatError]);

  const openNewJob = () => {
    if (enabledPlugins.length === 0) {
      toast(t('请先在「任务插件」中安装或启用定时任务插件'), 'warning');
      setActiveTab('plugins');
      return;
    }
    setActionOutcome(null);
    setTemplateNotice(null);
    setDraft(createDraftFromPlugin(enabledPlugins[0]));
  };

  const openConfigure = (job: TaskJob) => {
    setActionOutcome(null);
    setTemplateNotice(null);
    setDraft(createDraftFromJob(job, pluginMap.get(job.pluginId)));
  };

  const openCreateForPlugin = (plugin: TaskPlugin) => {
    setActiveTab('jobs');
    setActionOutcome(null);
    setTemplateNotice(null);
    setDraft(createDraftFromPlugin(plugin));
  };

  // --- 停用草稿：导入 / 编辑 / 版本 / 导出 / 删除 ---
  const openImportScript = () => {
    setScriptParsed(null);
    setScriptParseError(null);
    setScriptParsing(false);
    setScriptEditor({ mode: 'import', id: null, revision: null, script: '' });
  };

  // 对齐 A2A `openNewEditor`：用登录签到模板预填编辑器，仍只保存为停用草稿。
  const openNewScriptEditor = useCallback(() => {
    setScriptParsed(null);
    setScriptParseError(null);
    setScriptParsing(false);
    setScriptEditor({
      mode: 'import',
      id: null,
      revision: null,
      script: serializeTaskPluginFile(templateLoginCheckin()),
    });
  }, []);

  const openEditDraft = useCallback((target: TaskPluginDraft): void => {
    setBusyDraftId(target.id);
    void (async () => {
      try {
        const detail = await getTaskPluginDraft(target.id);
        setScriptParsed(null);
        setScriptParseError(null);
        setScriptParsing(false);
        setScriptEditor({
          mode: 'edit',
          id: detail.id,
          revision: detail.revision,
          script: detail.rawScript ?? '',
        });
      } catch (cause) {
        toast(formatError(cause), 'error');
      } finally {
        setBusyDraftId('');
      }
    })();
  }, [formatError, toast]);

  // 目录请求失败时保留深链供刷新重试。一次导航只打开一个弹窗，明确的草稿优先。
  const draftParam = params.get('draft');
  const pluginParam = params.get('plugin');
  const createScript = params.get('create') === 'script';
  const handledLink = useRef<URLSearchParams | null>(null);
  useEffect(() => {
    if (!payload || (!draftParam && !pluginParam && !createScript) || handledLink.current === params) return;
    // 路由替换可能晚于弹窗渲染，避免同一次导航重复触发。
    handledLink.current = params;
    const next = new URLSearchParams(params);
    next.delete('draft');
    next.delete('plugin');
    if (createScript) next.delete('create');
    if (draftParam) {
      const target = payload.drafts.find((item) => item.id === draftParam);
      if (target) {
        next.set('tab', 'plugins');
        openEditDraft(target);
      } else {
        toast(tRef.current('未找到草稿记录'), 'warning');
      }
    } else if (!pluginParam && createScript) {
      next.set('tab', 'plugins');
      openNewScriptEditor();
    } else {
      const target = payload.plugins.find((item) => item.id === pluginParam && item.enabled !== false);
      if (target) {
        setActionOutcome(null);
        setDraft(createDraftFromPlugin(target));
      } else {
        toast(tRef.current('未找到插件记录'), 'warning');
      }
    }
    setParams(next, { replace: true });
  }, [payload, draftParam, pluginParam, createScript, params, openNewScriptEditor, openEditDraft, setParams, toast]);

  const handlePickScriptFile = (file: File) => {
    void readFileText(file).then((text) => {
      setScriptEditor((prev) => (prev ? { ...prev, script: text } : prev));
    }).catch((cause) => toast(formatError(cause), 'error'));
  };

  const handleSaveScript = () => void (async () => {
    if (!scriptEditor) return;
    const current = scriptEditor;
    setScriptSaving(true);
    try {
      if (current.mode === 'edit' && current.id) {
        await updateTaskPluginDraft(current.id, current.script, current.revision ?? undefined);
        toast(t('草稿已保存；未经插件中心审批不会运行'), 'success');
      } else {
        await importTaskPluginDraft(current.script);
        toast(t('已保存为停用草稿；未经插件中心审批不会运行'), 'success');
      }
      setScriptEditor(null);
      await load();
    } catch (cause) {
      toast(formatError(cause), 'error');
      const status = typeof cause === 'object' && cause !== null && 'status' in cause
        ? (cause as { status?: unknown }).status
        : undefined;
      if (status === 409 && current.mode === 'edit' && current.id) {
        // 版本冲突：刷新草稿修订号，保留编辑器里的脚本内容
        try {
          const fresh = await getTaskPluginDraft(current.id);
          setScriptEditor((prev) => (prev ? { ...prev, revision: fresh.revision } : prev));
        } catch {
          // 草稿可能已被删除；下面的 load 会刷新列表
        }
        await load();
      }
    } finally {
      setScriptSaving(false);
    }
  })();

  const handleActivateVersion = (draft: TaskPluginDraft, version: string) => {
    if (versionsBusy) return;
    setVersionsBusy(true);
    void (async () => {
      try {
        await activateTaskPluginDraftVersion(draft.id, version);
        toast(t('已切换草稿当前版本为 v{{version}}', { version }), 'success');
        await load();
      } catch (cause) {
        toast(formatError(cause), 'error');
      } finally {
        setVersionsBusy(false);
      }
    })();
  };

  const handleDeleteVersion = (draft: TaskPluginDraft, version: string) => {
    if (versionsBusy) return;
    setConfirmState({
      title: t('删除草稿版本'),
      message: t('确定删除草稿「{{name}}」的版本 v{{version}} 吗？此操作不可撤销。', {
        name: draft.name || draft.id,
        version,
      }),
      confirmText: t('确认删除'),
      danger: true,
      onConfirm: async () => {
        setVersionsBusy(true);
        try {
          await deleteTaskPluginDraftVersion(draft.id, version);
          toast(t('已删除草稿版本 v{{version}}', { version }), 'success');
          await load();
        } catch (cause) {
          throw new Error(formatError(cause));
        } finally {
          if (mountedRef.current) setVersionsBusy(false);
        }
      },
    });
  };

  const handleExportDraft = (draft: TaskPluginDraft, version?: string) => void (async () => {
    setBusyDraftId(draft.id);
    try {
      const requestedVersion = version ?? draft.activeVersion;
      const res = await exportTaskPlugin(draft.id, requestedVersion, 'draft');
      if (!res.draft || res.version !== requestedVersion) {
        throw new Error(t('导出任务脚本失败：{{id}}', { id: draft.id }));
      }
      setExportDialog({
        title: t('导出任务脚本'),
        filename: res.filename,
        content: res.content,
        meta: `v${res.version} · sha256 ${res.sha256.slice(0, 16)}${res.draft ? ` · ${t('停用草稿')}` : ''}`,
        notice: res.draft
          ? t('仅导出草稿脚本头部与脚本体；不含任务参数、密钥与运行结果。草稿未经审批不会运行。')
          : t('仅导出脚本头部与脚本体；不含任务参数、密钥与运行结果。'),
      });
    } catch (cause) {
      toast(formatError(cause), 'error');
    } finally {
      setBusyDraftId('');
    }
  })();

  const handleExportPlugin = (plugin: TaskPlugin) => void (async () => {
    try {
      const res = await exportTaskPlugin(plugin.id, plugin.version, 'installed');
      if (res.draft || res.version !== plugin.version) {
        throw new Error(t('导出任务脚本失败：{{id}}', { id: plugin.id }));
      }
      setExportDialog({
        title: t('导出任务脚本'),
        filename: res.filename,
        content: res.content,
        meta: `v${res.version} · sha256 ${res.sha256.slice(0, 16)}`,
        notice: t('仅导出脚本头部与脚本体；不含任务参数、密钥与运行结果。'),
      });
    } catch (cause) {
      toast(formatError(cause), 'error');
    }
  })();

  const handleTogglePluginEnabled = (plugin: TaskPlugin, enabled: boolean) => void (async () => {
    setBusyPluginId(plugin.id);
    try {
      await patchTaskPluginEnabled(plugin.id, enabled);
      toast(
        enabled
          ? t('已启用插件「{{name}}」', { name: plugin.name || plugin.id })
          : t('已停用插件「{{name}}」', { name: plugin.name || plugin.id }),
        'success',
      );
      await load();
    } catch (cause) {
      toast(formatError(cause), 'error');
    } finally {
      setBusyPluginId('');
    }
  })();

  const confirmDeleteDraft = () => {
    if (!draftDeleteTarget) return;
    const target = draftDeleteTarget;
    setDraftDeleteTarget(null);
    void (async () => {
      setBusyDraftId(target.id);
      try {
        await deleteTaskPluginDraft(target.id);
        toast(t('已删除草稿「{{name}}」', { name: target.name || target.id }), 'success');
        await load();
      } catch (cause) {
        toast(formatError(cause), 'error');
      } finally {
        setBusyDraftId('');
      }
    })();
  };

  // --- 调度模板：导出 / 导入预填停用草稿 ---
  const handleExportTemplate = (job: TaskJob) => void (async () => {
    setJobBusy(job.id, true);
    try {
      const res = await exportTaskJobTemplate(job.id);
      setExportDialog({
        title: t('导出调度模板'),
        filename: res.filename,
        content: res.content,
        meta: t('调度模板 schema {{schema}}', { schema: res.template.schema ?? 1 }),
        notice: t('调度模板只包含 Cron、时区、超时与插件身份；不含任务参数、密钥、运行结果或历史。'),
      });
    } catch (cause) {
      toast(formatError(cause), 'error');
    } finally {
      setJobBusy(job.id, false);
    }
  })();

  const handleTemplateFile = (file: File) => void (async () => {
    setTemplateBusy(true);
    try {
      const text = await readFileText(file);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error(t('调度模板不是有效的 JSON 文件'));
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error(t('调度模板必须是 JSON 对象'));
      }
      // Portable schedule-only files are a separate, closed format. Never fall
      // through to the server template validator if a portable file is invalid.
      if ('schemaVersion' in parsed || ('kind' in parsed && parsed.kind === 'aigx.task-schedule')) {
        const imported = scheduleDraftFromTemplate(text, pluginList);
        if (!imported) throw new Error(t('调度模板格式不正确，或未找到唯一启用的对应任务插件。'));
        setActiveTab('jobs');
        setActionOutcome(null);
        setTemplateNotice(null);
        setDraft(current => current ?? imported);
        return;
      }
      const res = await validateTaskJobTemplate(parsed as TaskJobTemplate);
      const plugin = pluginMap.get(res.draft.pluginId);
      let notice: string | null = null;
      if (res.plugin.state !== 'ready') {
        // 直接采用后端判定的可用性状态（未安装 / 已停用 / 运行器未就绪）
        notice = t('模板指向的任务插件当前不可用：{{state}}。已预填停用草稿；插件可用且经插件中心审批前不能保存或运行。', {
          state: t(availabilityReason(res.plugin.state)),
        });
        toast(notice, 'warning');
      } else if (res.versionMismatch) {
        notice = t('模板记录的插件版本 {{expected}} 与当前启用版本 {{actual}} 不一致；已按当前可用插件预填停用草稿。', {
          expected: res.template.pluginVersion || '—',
          actual: res.plugin.version || '—',
        });
        toast(notice, 'warning');
      }
      setActiveTab('jobs');
      setActionOutcome(null);
      setTemplateNotice(notice);
      // 模板导入只预填停用草稿（enabled:false），不会直接创建或运行任务
      setDraft(createDraftFromTemplate(res.draft, plugin));
    } catch (cause) {
      toast(formatError(cause), 'error');
    } finally {
      setTemplateBusy(false);
    }
  })();

  const persistDraft = async (current: TaskJobDraft): Promise<TaskJob> => {
    const plugin = pluginMap.get(current.pluginId);
    const input = jobInputFromDraft(current, plugin, t('未命名任务'));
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
      toast(formatError(cause), 'error');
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
      setActionOutcome(failedOutcome(formatError(cause)));
    } finally {
      setActionBusyId('');
    }
  };

  const runJobMutation = async (jobId: string, fn: () => Promise<void>) => {
    setJobBusy(jobId, true);
    try {
      await fn();
    } catch (cause) {
      toast(formatError(cause), 'error');
    } finally {
      setJobBusy(jobId, false);
    }
  };

  const closeHistory = () => {
    historyRead.current?.controller.abort();
    historyRead.current = null;
    setHistoryJob(null);
    setRuns([]);
    setRunsError(null);
    setRunsLoading(false);
  };

  const openHistory = async (job: TaskJob) => {
    historyRead.current?.controller.abort();
    const controller = new AbortController();
    historyRead.current = { jobId: job.id, controller };
    setHistoryJob(job);
    setRuns([]);
    setRunsError(null);
    setRunsLoading(true);
    try {
      const list = await listTaskJobRuns(job.id, 50, controller.signal);
      if (controller.signal.aborted) return;
      if (list.some((run) => run.jobId !== job.id)) {
        setRunsError(t('日志加载失败，请重试'));
        return;
      }
      setRuns(list);
    } catch (cause) {
      if (!controller.signal.aborted) setRunsError(formatError(cause));
    } finally {
      if (!controller.signal.aborted) setRunsLoading(false);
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

  const handleClearRuns = () => {
    if (!historyJob) return;
    const target = historyJob;
    setConfirmState({
      title: t('清空运行记录'),
      message: t('清除任务「{{name}}」已结束的运行记录？运行中的记录会保留。此操作不可撤销。', { name: target.name }),
      confirmText: t('确认清空'),
      danger: true,
      onConfirm: async () => {
        try {
          await clearTaskJobRuns(target.id);
          if (!mountedRef.current) return;
          if (historyRead.current?.jobId === target.id) void openHistory(target);
          toast(t('已清除已结束的运行记录'), 'success');
        } catch (cause) {
          throw new Error(formatError(cause));
        }
      },
    });
  };

  const updatableCount = payload?.updates.length ?? 0;
  const previewSupported = payload?.previewSupported === true;
  const draftPlugin = draft ? pluginMap.get(draft.pluginId) : undefined;

  const emptyJobHint = enabledPlugins.length > 0
    ? t('已安装 {{count}} 个定时任务插件，点击「新建任务」即可添加自动执行计划。', { count: enabledPlugins.length })
    : t('请先在「任务插件」中安装并启用定时任务插件，再创建任务。');

  return (
    <div className="scheduled-page" data-testid="scheduled-tasks-page" data-tab={activeTab}>
      <PageHeader
        title={t('定时任务')}
        subtitle={t('定时插件与任务实例分开管理：安装插件不会创建或运行任务，任务实例也不代表已成功执行。')}
        actions={activeTab === 'jobs' ? (
          <Button variant="outline" size="sm" onClick={() => void load()}>{t('刷新')}</Button>
        ) : undefined}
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
              {pluginList.length + draftList.length > 0 ? <span className="scheduled-seg-count">{pluginList.length + draftList.length}</span> : null}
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
              <select
                className="scheduled-select"
                aria-label={t('按状态筛选')}
                value={jobStatusFilter}
                onChange={(event) => setJobStatusFilter(event.currentTarget.value as JobStatusFilter)}
              >
                <option value="all">{t('全部')}</option>
                <option value="enabled">{t('已启用')}</option>
                <option value="disabled">{t('已停用')}</option>
                <option value="error">{t('异常')}</option>
              </select>
              <input
                ref={templateInputRef}
                type="file"
                accept="application/json,.json"
                className="scheduled-file-input"
                aria-label={t('导入调度模板文件')}
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  if (file) handleTemplateFile(file);
                }}
              />
              <Button
                variant="outline"
                size="sm"
                loading={templateBusy}
                title={t('导入调度模板只预填停用草稿，不执行脚本')}
                onClick={() => templateInputRef.current?.click()}
              >
                {t('导入模板')}
              </Button>
              <Button size="sm" onClick={openNewJob}>{t('新建任务')}</Button>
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
            </>
          )}
        </div>
      </div>

      {error ? <div className="scheduled-alert" role="alert">{error}</div> : null}

      <ScheduledCaptchaPanel />

      {activeTab === 'jobs' ? (
        !loaded ? (
          <div className="scheduled-loading" role="status">{t('正在加载定时任务…')}</div>
        ) : filteredJobs.length === 0 ? (
          <div className="scheduled-empty" role="status" data-testid="scheduled-jobs-empty">
            <div className="scheduled-empty-title">
              {jobs.length === 0 ? t('还没有定时任务') : t('没有匹配的任务')}
            </div>
            <div className="scheduled-empty-desc">
              {jobs.length === 0 ? emptyJobHint : t('调整搜索词、插件或状态筛选后再查看。')}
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
                  <Button size="sm" variant="outline" onClick={openNewScriptEditor}>{t('编写脚本任务')}</Button>
                </>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => { setSearch(''); setPluginFilter('all'); setJobStatusFilter('all'); }}
                >
                  {t('重置筛选')}
                </Button>
              )}
            </div>
          </div>
        ) : (
          <ScheduledJobsTable
            jobs={filteredJobs}
            pluginMap={pluginMap}
            installs={installList}
            proxySupported={proxySupported}
            proxies={proxies}
            busyJobIds={busyJobIds}
            onToggle={handleToggle}
            onRun={handleRun}
            onStop={handleStop}
            onConfigure={openConfigure}
            onHistory={(job) => void openHistory(job)}
            onDuplicate={handleDuplicate}
            onDelete={setDeleteTarget}
            onExportTemplate={handleExportTemplate}
            onProxyChange={handleProxyChange}
          />
        )
      ) : (
        <ScheduledPluginsTab
          plugins={pluginList}
          drafts={draftList}
          payload={payload}
          status={pluginStatus}
          onStatusChange={setPluginStatus}
          query={pluginQuery}
          jobCounts={jobCounts}
          onCreateJob={openCreateForPlugin}
          onViewJobs={(pluginId) => {
            setSearch('');
            setPluginFilter(pluginId);
            setJobStatusFilter('all');
            setActiveTab('jobs');
          }}
          onRefresh={() => void load()}
          onImportScript={openImportScript}
          onNewScript={openNewScriptEditor}
          onInstallPlugin={() => {
            navigate('/plugins?rail=scheduled');
          }}
          onResetFilters={() => { setPluginQuery(''); setPluginStatus('all'); }}
          onEditDraft={openEditDraft}
          onManageVersions={(draft) => setVersionsDraftId(draft.id)}
          onExportDraft={(draft) => handleExportDraft(draft)}
          onDeleteDraft={setDraftDeleteTarget}
          onExportPlugin={handleExportPlugin}
          busyDraftId={busyDraftId}
          onToggleEnabled={handleTogglePluginEnabled}
          busyPluginId={busyPluginId}
        />
      )}

      <ScheduledJobConfigDialog
        draft={draft}
        draftPlugin={draftPlugin}
        enabledPlugins={enabledPlugins}
        templateNotice={templateNotice}
        proxySupported={proxySupported}
        proxies={proxies}
        cronPreview={cronPreview}
        saving={saving}
        actionBusyId={actionBusyId}
        actionOutcome={actionOutcome}
        onChangeDraft={(updater) => setDraft((prev) => (prev ? updater(prev) : prev))}
        onSelectPlugin={(pluginId) => {
          const next = pluginMap.get(pluginId);
          if (next) {
            setActionOutcome(null);
            setTemplateNotice(null);
            setDraft(createDraftFromPlugin(next));
          }
        }}
        onEditPlugin={(plugin) => void (async () => {
          // 已审批启用的插件不能原地编辑：导出为单文件脚本后在编辑器里作为新草稿打开。
          try {
            const res = await exportTaskPlugin(plugin.id, plugin.version, 'installed');
            if (res.draft || res.version !== plugin.version) {
              throw new Error(t('导出任务脚本失败：{{id}}', { id: plugin.id }));
            }
            setScriptParsed(null);
            setScriptParseError(null);
            setScriptParsing(false);
            setScriptEditor({ mode: 'import', id: null, revision: null, script: res.content });
          } catch (cause) {
            toast(formatError(cause), 'error');
          }
        })()}
        onTriggerAction={handleTriggerAction}
        onSave={() => void handleSaveDraft()}
        onClose={() => { setDraft(null); setTemplateNotice(null); }}
      />

      <ScheduledJobHistoryDialog
        job={historyJob}
        runs={runs}
        loading={runsLoading}
        error={runsError}
        onClose={closeHistory}
        onRefresh={() => { if (historyJob) void openHistory(historyJob); }}
        onClear={handleClearRuns}
      />

      <ScheduledJobDeleteDialog
        target={deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onConfirm={confirmDelete}
      />

      <ScheduledScriptDialog
        editor={scriptEditor}
        parsing={scriptParsing}
        parseError={scriptParseError}
        parsed={scriptParsed}
        saving={scriptSaving}
        previewSupported={previewSupported}
        previewReason={payload?.previewReason}
        onPreview={async (rawScript, actionId, values) => {
          const res = await previewTaskPlugin(rawScript, actionId, values);
          return { outcome: res.outcome, storage: res.storage };
        }}
        onChangeScript={(script) => setScriptEditor((prev) => (prev ? { ...prev, script } : prev))}
        onPickFile={handlePickScriptFile}
        onSave={handleSaveScript}
        onClose={() => { if (!scriptSaving) setScriptEditor(null); }}
      />

      <ScheduledDraftVersionsDialog
        draft={versionsDraft}
        busy={versionsBusy}
        onActivate={handleActivateVersion}
        onDelete={handleDeleteVersion}
        onExport={(draft, version) => void handleExportDraft(draft, version)}
        onClose={() => { if (!versionsBusy) setVersionsDraftId(null); }}
      />

      <ScheduledExportDialog
        state={exportDialog}
        onClose={() => setExportDialog(null)}
      />

      <Modal
        open={draftDeleteTarget !== null}
        onClose={() => setDraftDeleteTarget(null)}
        title={t('删除脚本草稿')}
        size="sm"
        footer={(
          <>
            <Button variant="outline" onClick={() => setDraftDeleteTarget(null)}>{t('取消')}</Button>
            <Button variant="danger" onClick={confirmDeleteDraft}>{t('确认删除')}</Button>
          </>
        )}
      >
        {draftDeleteTarget ? (
          <div className="scheduled-delete-body">
            <p style={{ margin: 0, fontSize: '0.85rem', lineHeight: 1.6 }}>
              {t('将删除草稿「{{name}}」及其全部版本，此操作不可撤销。', {
                name: draftDeleteTarget.name || draftDeleteTarget.id,
              })}
            </p>
            <p className="scheduled-hint">
              {t('删除草稿不会影响插件中心已审批启用的插件，也不会删除已创建的任务实例。')}
            </p>
          </div>
        ) : null}
      </Modal>
      <ConfirmDialog
        state={confirmState}
        onClose={() => setConfirmState(null)}
      />
    </div>
  );
}

export default ScheduledTasksPage;
