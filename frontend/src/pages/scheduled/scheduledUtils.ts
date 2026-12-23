/**
 * 定时任务页（A2A v3.7.4 `scheduled-jobs-page` 1:1）的纯函数与常量。
 *
 * 与 A2A `task-plugins-types.ts` / `task-job-dialogs.tsx` 同口径：
 * - 草稿形状、默认值、提交负载、时间/耗时格式、cron 预设与时区列表；
 * - 过滤与状态判定，全部可单测，不含副作用。
 */
import type {
  TaskJob,
  TaskJobInput,
  TaskPlugin,
  TaskPluginAvailabilityState,
  TaskPluginDraft,
  TaskPluginInstallState,
} from '../../api/taskPlugins';
import {
  draftValuesFromJob,
  fieldDefaultValues,
  submittedClearSecrets,
  submittedValues,
  type TaskFormManifest,
} from '../../components/plugins/taskFormValues';

export const TASK_SCHEDULE_BYTES = 8192;

export function taskScheduleTemplate(job: Pick<TaskJob, 'pluginId' | 'cronExpression' | 'timezone' | 'timeoutSeconds'>) {
  return { schemaVersion: 1, kind: 'aigx.task-schedule', pluginId: job.pluginId,
    cronExpression: job.cronExpression, timezone: job.timezone, timeoutSeconds: job.timeoutSeconds } as const;
}

export function parseTaskScheduleTemplate(text: string) {
  if (new TextEncoder().encode(text).length > TASK_SCHEDULE_BYTES) return null;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const keys = ['schemaVersion', 'kind', 'pluginId', 'cronExpression', 'timezone', 'timeoutSeconds'];
  if (Object.keys(v).length !== keys.length || !keys.every(key => Object.prototype.hasOwnProperty.call(v, key))
      || v.schemaVersion !== 1 || v.kind !== 'aigx.task-schedule'
      || typeof v.pluginId !== 'string' || !v.pluginId.trim() || v.pluginId.length > 200
      || typeof v.cronExpression !== 'string' || !v.cronExpression.trim() || v.cronExpression.length > 160
      || typeof v.timezone !== 'string' || !v.timezone.trim() || v.timezone.length > 80
      || typeof v.timeoutSeconds !== 'number' || !Number.isInteger(v.timeoutSeconds)
      || v.timeoutSeconds < 1 || v.timeoutSeconds > 300) return null;
  return taskScheduleTemplate({ pluginId: v.pluginId, cronExpression: v.cronExpression,
    timezone: v.timezone, timeoutSeconds: v.timeoutSeconds });
}

export function scheduleDraftFromTemplate(text: string, installed: readonly TaskPlugin[]): TaskJobDraft | null {
  const template = parseTaskScheduleTemplate(text);
  if (!template) return null;
  const targets = installed.filter(plugin => plugin.enabled && plugin.id === template.pluginId);
  if (targets.length !== 1 || !targets[0]) return null;
  return { ...createDraftFromPlugin(targets[0]), enabled: false, cronExpression: template.cronExpression,
    timezone: template.timezone, timeoutSeconds: template.timeoutSeconds };
}

export type ScheduledTab = 'jobs' | 'plugins';

/** A2A `PluginStatusFilter` 子集：任务插件 tab 的筛选（官方商店恒为 0，AIGX 无远端商店）。 */
export type PluginStatusFilter = 'all' | 'installed' | 'missing' | 'updatable';

/** 定时任务 tab 的状态筛选。 */
export type JobStatusFilter = 'all' | 'enabled' | 'disabled' | 'error';

export const UNTITLED_JOB_KEY = '未命名任务';
export const DEFAULT_ERROR_KEY = '操作失败，请稍后重试。';

export const TASK_TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'UTC',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/London',
];

export const TASK_CRON_PRESETS: readonly { label: string; cron: string }[] = [
  { label: '每天 09:00', cron: '0 9 * * *' },
  { label: '每天 00:05', cron: '5 0 * * *' },
  { label: '每小时', cron: '0 * * * *' },
  { label: '每 15 分钟', cron: '*/15 * * * *' },
];

/** 与 A2A `TaskJobDraft` 同形状（`proxyId` 恒为空串；AIGX 无任务代理）。 */
export type TaskJobDraft = {
  id: string | null;
  pluginId: string;
  name: string;
  cronExpression: string;
  timezone: string;
  timeoutSeconds: number;
  proxyId: string;
  enabled: boolean;
  values: Record<string, unknown>;
  savedSecrets: Record<string, boolean>;
  clearSecrets: string[];
  statusSummary: Record<string, string>;
};

/** A2A `formatTaskDateTime`：月/日 + 时:分:秒（24 小时制）。 */
export function formatTaskDateTime(ts: number | null | undefined, lang?: string): string {
  if (!ts || !Number.isFinite(ts)) return '—';
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '—';
  const locale = lang || (typeof document !== 'undefined' ? document.documentElement.lang || undefined : undefined);
  return date.toLocaleString(locale, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

/** A2A `formatTaskDuration`：`<1s` 用 ms，其余保留 1 位小数秒。 */
export function formatTaskDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function manifestOf(plugin: TaskPlugin | undefined): TaskFormManifest | undefined {
  if (!plugin) return undefined;
  return {
    sourceKey: JSON.stringify([plugin.id, plugin.version, plugin.archiveSha256, plugin.moduleSha256]),
    fields: plugin.fields,
    actions: plugin.actions,
    statusFields: plugin.statusFields,
  };
}

/** A2A `createDraftFromPlugin`：用插件默认 cron/时区/超时与字段默认值起新草稿。 */
export function createDraftFromPlugin(plugin: TaskPlugin): TaskJobDraft {
  return {
    id: null,
    pluginId: plugin.id,
    name: plugin.name,
    cronExpression: plugin.defaultCron || '0 9 * * *',
    timezone: plugin.defaultTimezone || 'Asia/Shanghai',
    timeoutSeconds: plugin.defaultTimeout || 60,
    proxyId: '',
    enabled: true,
    values: fieldDefaultValues(plugin.fields),
    savedSecrets: {},
    clearSecrets: [],
    statusSummary: {},
  };
}

/** A2A `createDraftFromJob`：编辑已有任务；不把密钥明文带回表单。 */
export function createDraftFromJob(job: TaskJob, plugin?: TaskPlugin): TaskJobDraft {
  const base = plugin ? fieldDefaultValues(plugin.fields) : {};
  const values = plugin ? draftValuesFromJob(plugin.fields, job.values ?? {}) : { ...job.values };
  return {
    id: job.id,
    pluginId: job.pluginId,
    name: job.name,
    cronExpression: job.cronExpression,
    timezone: job.timezone,
    timeoutSeconds: job.timeoutSeconds,
    proxyId: job.proxyId ?? '',
    enabled: job.enabled,
    values: { ...base, ...values },
    savedSecrets: { ...(job.savedSecrets ?? {}) },
    clearSecrets: [],
    statusSummary: { ...(job.statusSummary ?? {}) },
  };
}

/** A2A `persistDraft` 的 payload（AIGX 后端已接受空的 `proxyId`）。 */
export function jobInputFromDraft(
  draft: TaskJobDraft,
  plugin?: TaskPlugin,
  untitledName = UNTITLED_JOB_KEY,
): TaskJobInput {
  const fields = plugin?.fields ?? [];
  return {
    pluginId: draft.pluginId,
    name: draft.name.trim() || plugin?.name || untitledName,
    cronExpression: draft.cronExpression.trim(),
    timezone: draft.timezone || 'Asia/Shanghai',
    timeoutSeconds: Number(draft.timeoutSeconds) || 60,
    proxyId: draft.proxyId || '',
    enabled: draft.enabled,
    values: submittedValues(fields, draft.values),
    clearSecrets: submittedClearSecrets(fields, draft.clearSecrets),
  };
}

/** A2A `filteredJobs`：插件过滤 + 状态过滤 + 关键词（任务名 / 插件名 / cron）。 */
export function filterScheduledJobs(
  jobs: readonly TaskJob[],
  pluginMap: ReadonlyMap<string, TaskPlugin>,
  search: string,
  pluginFilter: string,
  statusFilter: JobStatusFilter = 'all',
): TaskJob[] {
  const q = search.trim().toLowerCase();
  return jobs.filter((job) => {
    if (pluginFilter !== 'all' && job.pluginId !== pluginFilter) return false;
    if (statusFilter === 'enabled' && !job.enabled) return false;
    if (statusFilter === 'disabled' && job.enabled) return false;
    if (statusFilter === 'error') {
      const kind = jobStatusKind(job.lastStatus, job.lastFailureCode);
      if (kind !== 'failed' && kind !== 'uncertain') return false;
    }
    if (!q) return true;
    const plugin = pluginMap.get(job.pluginId);
    return `${job.name} ${plugin?.name || job.pluginId} ${job.cronExpression}`.toLowerCase().includes(q);
  });
}

/**
 * 最近执行分类：running / success / failed / stopped / uncertain / none。
 * `uncertain` 且 failureCode=cancelled 是用户主动停止（已停止）；其它 uncertain
 * 是结果未知（进程中断/无法确认），两者都不自动重跑。
 */
export type JobStatusKind = 'running' | 'success' | 'failed' | 'stopped' | 'uncertain' | 'none';

export function jobStatusKind(
  status: string | null | undefined,
  failureCode?: string | null,
): JobStatusKind {
  if (status === 'running') return 'running';
  if (status === 'success' || status === 'succeeded') return 'success';
  if (status === 'failed' || status === 'error') return 'failed';
  if (status === 'uncertain') return failureCode === 'cancelled' ? 'stopped' : 'uncertain';
  return 'none';
}

/** A2A `TaskJobHistorySheet` 的触发来源文案键。 */
export function runTriggerLabel(triggerType: string, triggerLabel: string): string {
  if (triggerType === 'schedule') return '定时触发';
  if (triggerType === 'manual') return '手动运行';
  return triggerLabel || '按钮操作';
}

/** 运行记录状态分类（成功 / 失败 / 已停止 / 结果未知 / 运行中）。 */
export type RunStatusKind = 'success' | 'failed' | 'stopped' | 'uncertain' | 'running';

export function runStatusKind(status: string, failureCode?: string | null): RunStatusKind {
  if (status === 'success' || status === 'succeeded') return 'success';
  if (status === 'failed' || status === 'error') return 'failed';
  if (status === 'uncertain') return failureCode === 'cancelled' ? 'stopped' : 'uncertain';
  return 'running';
}

/**
 * 任务关联插件的可用性分类：区分 未安装 / 已停用 / 运行器未就绪 / 可用。
 * 只用 `/api/task-plugins` payload 的 `plugins`（已启用已审批）与 `installs`
 * （插件中心安装记录）判断，不做启发式猜测。
 */
export function pluginAvailabilityOf(
  pluginId: string,
  pluginMap: ReadonlyMap<string, TaskPlugin>,
  installs: readonly TaskPluginInstallState[],
): TaskPluginAvailabilityState {
  const plugin = pluginMap.get(pluginId);
  if (plugin) return plugin.runtimeReady === false ? 'runner_not_ready' : 'ready';
  const install = installs.find((item) => item.pluginId === pluginId);
  if (!install || install.state === 'uninstalled') return 'not_installed';
  if (install.state === 'disabled' || install.state === 'approved') return 'disabled';
  // Enabled install that did not resolve (approval/digest/artifact issue) → runner not ready.
  return 'runner_not_ready';
}

/** 可用性状态对应的原因文案（调用方用 t() 翻译）。 */
export function availabilityReason(state: TaskPluginAvailabilityState): string {
  if (state === 'ready') return '插件可用';
  if (state === 'disabled') return '插件已停用';
  if (state === 'runner_not_ready') return '运行器未就绪';
  return '插件未安装';
}

/**
 * 从调度模板预填的停用草稿：只带 pluginId / Cron / 时区 / 超时，enabled 恒为 false。
 * 插件可用时继承其字段默认值；不可用时仍可打开草稿但不能保存/运行。
 */
export function createDraftFromTemplate(
  prefill: { pluginId: string; cronExpression: string; timezone: string; timeoutSeconds: number },
  plugin?: TaskPlugin,
): TaskJobDraft {
  const base = plugin ? createDraftFromPlugin(plugin) : null;
  return {
    id: null,
    pluginId: prefill.pluginId,
    name: base?.name || prefill.pluginId,
    cronExpression: prefill.cronExpression,
    timezone: prefill.timezone || base?.timezone || 'Asia/Shanghai',
    timeoutSeconds: prefill.timeoutSeconds || base?.timeoutSeconds || 60,
    proxyId: '',
    // 模板导入只生成停用草稿，绝不默认启用。
    enabled: false,
    values: base?.values ?? {},
    savedSecrets: {},
    clearSecrets: [],
    statusSummary: {},
  };
}

/** 关键词过滤停用草稿（name / id / description）。 */
export function filterDraftsByQuery(drafts: readonly TaskPluginDraft[], query: string): TaskPluginDraft[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...drafts];
  return drafts.filter((draft) =>
    `${draft.name} ${draft.id} ${draft.description}`.toLowerCase().includes(q));
}

/** A2A 任务插件 tab 计数（`store`/`updates` 在 AIGX 恒为空 → 0；`all` 包含停用草稿）。 */
export function pluginTabCounts(
  plugins: readonly TaskPlugin[],
  store: readonly unknown[],
  updates: readonly unknown[],
  drafts: readonly unknown[] = [],
): {
  all: number;
  installed: number;
  missing: number;
  updatable: number;
} {
  const installed = plugins.length;
  const missing = store.filter((item) => {
    const row = item as { installed?: unknown };
    return row.installed !== true;
  }).length;
  return {
    all: installed + missing + drafts.length,
    installed,
    missing,
    updatable: updates.length,
  };
}

/** 按 A2A `PluginStatusFilter` 过滤插件（AIGX 没有未安装的 store 条目）。 */
export function filterPluginsByStatus(
  plugins: readonly TaskPlugin[],
  _store: readonly { installed?: boolean }[],
  status: PluginStatusFilter,
): TaskPlugin[] {
  if (status === 'installed' || status === 'updatable') {
    return status === 'updatable' ? [] : [...plugins];
  }
  // 'all' 与 'missing'：store 条目在 AIGX 恒空，二者都只剩已安装插件或空。
  return status === 'all' ? [...plugins] : [];
}

/** 关键词过滤任务插件（name / id / description）。 */
export function filterPluginsByQuery(plugins: readonly TaskPlugin[], query: string): TaskPlugin[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...plugins];
  return plugins.filter((plugin) =>
    `${plugin.name} ${plugin.id} ${plugin.description}`.toLowerCase().includes(q));
}

/** 解析 `?tab=`；未知值回退 jobs。 */
export function parseScheduledTab(raw: string | null): ScheduledTab {
  return raw === 'plugins' ? 'plugins' : 'jobs';
}

/** 同步 tab 到 URL 查询参数（`jobs` 默认不写 tab，保持干净书签）。 */
export function tabParams(params: URLSearchParams, tab: ScheduledTab): URLSearchParams {
  const next = new URLSearchParams(params);
  if (tab === 'jobs') next.delete('tab');
  else next.set('tab', tab);
  return next;
}

/** A2A `errorMessage(cause)`：取 Error / 带 message 对象的文案，不给空串。 */
export function errorMessageOf(cause: unknown, fallback = DEFAULT_ERROR_KEY): string {
  if (cause && typeof cause === 'object' && 'message' in cause) {
    const message = (cause as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return fallback;
}
