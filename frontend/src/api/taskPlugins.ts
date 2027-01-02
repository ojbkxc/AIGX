/**
 * 定时任务插件 / 任务实例管理 API（对齐 Agent2API v3.7.4 `/api/task-plugins*`
 * 与 `/api/task-jobs*`）。
 *
 * 所有端点都需要管理员会话并带 `Cache-Control: no-store`；响应外层统一为
 * `{success:true,data:...}` / `{success:false,error:...}`。这里只做传输与形状
 * 校验：不合成任务实例、不把未就绪的插件当成可用、不缓存任何结果。
 */
import { authHeaders, handleUnauthorized } from './auth-session';

const PLUGINS_PATH = '/api/task-plugins';
const JOBS_PATH = '/api/task-jobs';
/** 已安装脚本更新评估（插件中心脚本清单接口，非 task-plugins 命名空间）。 */
const SCRIPTS_UPDATE_CHECK_PATH = '/api/plugins/scripts/update-check';

export type TaskPluginField = {
  key: string;
  label: string;
  type: string;
  placeholder: string;
  description: string;
  required: boolean;
  secret: boolean;
  group: string;
  defaultValue: unknown;
  min: number | null;
  max: number | null;
  unit: string;
  options: { value: string; label: string }[];
  when: { key: string; equals: string } | null;
};

export type TaskPluginAction = {
  id: string;
  label: string;
  variant: string;
  placement: string;
  attachToField: string | null;
  confirm: string | null;
  cooldownSeconds: number | null;
};

export type TaskPlugin = {
  id: string;
  name: string;
  description: string;
  version: string;
  icon: string;
  defaultCron: string;
  defaultTimezone: string;
  defaultTimeout: number;
  domains: string[];
  declaresNotify: boolean;
  declaresCaptcha: boolean;
  fields: TaskPluginField[];
  actions: TaskPluginAction[];
  statusFields: { key: string; label: string }[];
  archiveSha256: string;
  moduleSha256: string;
  runtimeReady: boolean;
  notifyChannel: string;
  captchaChannel: string;
  /** 插件中心安装记录的持久化启停状态（存量启用安装为 true；列表含已停用安装项）。 */
  enabled?: boolean;
  notifyAllowed?: boolean;
  captchaAllowed?: boolean;
  source?: string;
};

export type TaskJob = {
  id: string;
  pluginId: string;
  name: string;
  cronExpression: string;
  timezone: string;
  timeoutSeconds: number;
  /** A2A v3.7.4 carries `proxyId`; AIGX always reports the empty string (no task proxy pool). */
  proxyId?: string;
  enabled: boolean;
  values: Record<string, unknown>;
  savedSecrets: Record<string, boolean>;
  statusSummary: Record<string, string>;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: string | null;
  lastDurationMs: number | null;
  lastError: string | null;
  /** Failure classification of the latest run (`cancelled` = 已停止, others = 结果未知). */
  lastFailureCode?: string | null;
  createdAt: number;
  updatedAt: number;
};

/** A2A-shaped **disabled draft** task plugin (never approved, never runnable). */
export type TaskPluginDraftVersion = {
  version: string;
  revision: number;
  active: boolean;
  sha256: string;
  createdAt: number;
  updatedAt: number;
  updatedBy: string;
};

export type TaskPluginDraft = {
  id: string;
  name: string;
  description: string;
  version: string;
  icon: string;
  defaultCron: string;
  defaultTimezone: string;
  defaultTimeout: number;
  domains: string[];
  declaresNotify: boolean;
  declaresCaptcha: boolean;
  fields: TaskPluginField[];
  actions: TaskPluginAction[];
  statusFields: { key: string; label: string }[];
  enabled: false;
  notifyAllowed: false;
  captchaAllowed: false;
  source: string;
  draft: true;
  approved: false;
  runnable: false;
  approvalRequired: true;
  revision: number;
  activeVersion: string;
  versions: TaskPluginDraftVersion[];
  createdAt: number;
  updatedAt: number;
  updatedBy: string;
  /** Present only on the single-draft detail endpoint. Never includes job values/secrets. */
  rawScript?: string;
};

/** Scheduled-task install record regardless of enabled state (for availability classification). */
export type TaskPluginInstallState = {
  pluginId: string;
  state: string;
  disabled: boolean;
  activeVersion: string | null;
  installedVersions: string[];
};

/** Exported single-file task script (header + body only, no secrets/results). */
export type TaskPluginExport = {
  filename: string;
  content: string;
  sha256: string;
  version: string;
  draft: boolean;
  approvalRequired: boolean;
  runnable: boolean;
};

/** Exported re-importable task plugin ZIP package (pack.json + script.js + icon). */
export type TaskPluginExportZip = {
  draft?: boolean;
  filename: string;
  zipBase64: string;
  size: number;
  version: string;
};

/** Schedule template: cron/timezone/timeout + plugin identity only. */
export type TaskJobTemplate = {
  schema?: number;
  kind?: string;
  pluginId: string;
  pluginVersion?: string | null;
  cronExpression: string;
  timezone?: string;
  timeoutSeconds?: number;
};

export type TaskPluginAvailabilityState =
  | 'ready'
  | 'runner_not_ready'
  | 'disabled'
  | 'not_installed';

export type TaskJobTemplateValidation = {
  valid: boolean;
  template: TaskJobTemplate;
  plugin: {
    pluginId: string;
    available: boolean;
    state: TaskPluginAvailabilityState;
    runtimeReady: boolean;
    version?: string | null;
  };
  versionMismatch: boolean;
  draft: {
    pluginId: string;
    cronExpression: string;
    timezone: string;
    timeoutSeconds: number;
    enabled: false;
  };
};

export type TaskJobTemplateExport = {
  filename: string;
  content: string;
  template: TaskJobTemplate;
};

export type TaskScriptParseResult = {
  plugin: TaskPlugin;
  rawScript: string;
};

/** `GET /api/task-plugins` payload, keeping A2A's `{plugins, store, updates}` shape. */
export type TaskPluginsPayload = {
  plugins: TaskPlugin[];
  /** Disabled drafts (import/edit/export only; never runnable). */
  drafts: TaskPluginDraft[];
  /** Scheduled-task install states (enabled/disabled/uninstalled) for availability badges. */
  installs: TaskPluginInstallState[];
  store: { id?: string; name?: string; installed?: boolean }[];
  updates: { id?: string; latest?: string }[];
  /** True only when the deployment supports task proxy selection (AIGX: false). */
  proxySupported: boolean;
  /** True when `/api/task-plugins/preview` (sandbox trial run) is available. */
  previewSupported?: boolean;
  /** Honest reason shown when the sandbox trial-run is unavailable. */
  previewReason?: string;
};

/** 代理池节点（任务网络代理选择项）。 */
export type TaskProxyOption = { id: string; name: string };

/** `GET /api/task-jobs` payload, keeping A2A's `{jobs, proxies}` shape. */
export type TaskJobsPayload = {
  jobs: TaskJob[];
  proxies: TaskProxyOption[];
  /** True only when the deployment supports task proxy selection (AIGX: false). */
  proxySupported: boolean;
};

export type TaskCronPreview = {
  valid: boolean;
  nextRunAt?: number | null;
  nextRuns?: number[];
  error?: string;
};

export type TaskJobPatch = {
  enabled?: boolean;
  /** Only the empty string is accepted by AIGX (no task proxy pool). */
  proxyId?: string;
};

export type TaskJobRun = {
  id: number;
  jobId: string;
  triggerType: string;
  triggerLabel: string;
  status: string;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  output: string;
  error: string | null;
  failureCode?: string;
};

export type TaskJobInput = {
  pluginId: string;
  name: string;
  cronExpression: string;
  timezone: string;
  timeoutSeconds: number;
  /** A2A parity: omitted or empty on AIGX (no task proxy pool). */
  proxyId?: string;
  enabled: boolean;
  values: Record<string, unknown>;
  clearSecrets?: string[];
};

/** Normalized sandbox result returned by `/run` and `/action` (A2A camelCase). */
export type TaskExecutionOutcome = {
  success: boolean;
  uncertain: boolean;
  durationMs: number;
  output: string;
  error: string | null;
  failureCode?: string;
  message: string | null;
  level: string | null;
  qrText: string | null;
  qrImageDataUrl: string | null;
  imageDataUrl: string | null;
  statusPatch: Record<string, string> | null;
  patchForm: Record<string, unknown> | null;
  storageUpdated: boolean;
};

export type TaskJobOutcome = {
  outcome: TaskExecutionOutcome;
  job: TaskJob | null;
};

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  const row = objectOf(value);
  return !!row && Object.values(row).every(item => typeof item === 'string');
}

function isBooleanRecord(value: unknown): value is Record<string, boolean> {
  const row = objectOf(value);
  return !!row && Object.values(row).every(item => typeof item === 'boolean');
}

function isFieldOption(value: unknown): boolean {
  const row = objectOf(value);
  return !!row && typeof row.value === 'string' && typeof row.label === 'string';
}

function isField(value: unknown): boolean {
  const row = objectOf(value);
  if (!row || typeof row.key !== 'string' || typeof row.label !== 'string'
      || typeof row.type !== 'string' || typeof row.required !== 'boolean'
      || typeof row.secret !== 'boolean') return false;
  const when = row.when;
  if (when !== undefined && when !== null) {
    const condition = objectOf(when);
    if (!condition || typeof condition.key !== 'string' || typeof condition.equals !== 'string') return false;
  }
  return row.options === undefined
    || (Array.isArray(row.options) && row.options.every(isFieldOption));
}

function isAction(value: unknown): boolean {
  const row = objectOf(value);
  return !!row && typeof row.id === 'string' && typeof row.label === 'string';
}

function isPlugin(value: unknown): value is TaskPlugin {
  const row = objectOf(value);
  return !!row
    && typeof row.id === 'string' && row.id.length > 0
    && typeof row.name === 'string'
    && typeof row.version === 'string'
    && typeof row.defaultCron === 'string'
    && typeof row.defaultTimezone === 'string'
    && isFiniteNumber(row.defaultTimeout)
    && typeof row.runtimeReady === 'boolean'
    && Array.isArray(row.domains) && row.domains.every(item => typeof item === 'string')
    && typeof row.declaresNotify === 'boolean'
    && typeof row.declaresCaptcha === 'boolean'
    && Array.isArray(row.fields) && row.fields.every(isField)
    && Array.isArray(row.actions) && row.actions.every(isAction)
    && Array.isArray(row.statusFields)
    && row.statusFields.every(item => {
      const status = objectOf(item);
      return !!status && typeof status.key === 'string' && typeof status.label === 'string';
    })
    && typeof row.archiveSha256 === 'string'
    && typeof row.moduleSha256 === 'string'
    && typeof row.notifyChannel === 'string'
    && typeof row.captchaChannel === 'string';
}

function isDraftVersion(value: unknown): boolean {
  const row = objectOf(value);
  return !!row
    && typeof row.version === 'string'
    && isFiniteNumber(row.revision)
    && typeof row.active === 'boolean'
    && typeof row.sha256 === 'string'
    && isFiniteNumber(row.createdAt)
    && isFiniteNumber(row.updatedAt)
    && typeof row.updatedBy === 'string';
}

function isDraft(value: unknown): value is TaskPluginDraft {
  const row = objectOf(value);
  return !!row
    && typeof row.id === 'string' && row.id.length > 0
    && typeof row.name === 'string'
    && typeof row.version === 'string'
    && typeof row.defaultCron === 'string'
    && typeof row.defaultTimezone === 'string'
    && isFiniteNumber(row.defaultTimeout)
    && Array.isArray(row.domains) && row.domains.every(item => typeof item === 'string')
    && typeof row.declaresNotify === 'boolean'
    && typeof row.declaresCaptcha === 'boolean'
    && Array.isArray(row.fields) && row.fields.every(isField)
    && Array.isArray(row.actions) && row.actions.every(isAction)
    && Array.isArray(row.statusFields)
    && row.draft === true
    && row.approved === false
    && row.runnable === false
    && row.approvalRequired === true
    && isFiniteNumber(row.revision)
    && typeof row.activeVersion === 'string'
    && Array.isArray(row.versions) && row.versions.every(isDraftVersion)
    && isFiniteNumber(row.createdAt)
    && isFiniteNumber(row.updatedAt)
    && (row.rawScript === undefined || typeof row.rawScript === 'string');
}

function isInstallState(value: unknown): value is TaskPluginInstallState {
  const row = objectOf(value);
  return !!row
    && typeof row.pluginId === 'string'
    && typeof row.state === 'string'
    && typeof row.disabled === 'boolean'
    && (row.activeVersion === null || row.activeVersion === undefined || typeof row.activeVersion === 'string')
    && Array.isArray(row.installedVersions)
    && row.installedVersions.every(item => typeof item === 'string');
}

function isExport(value: unknown): value is TaskPluginExport {
  const row = objectOf(value);
  return !!row
    && typeof row.filename === 'string'
    && typeof row.content === 'string'
    && typeof row.sha256 === 'string'
    && typeof row.version === 'string'
    && typeof row.draft === 'boolean'
    && typeof row.approvalRequired === 'boolean'
    && typeof row.runnable === 'boolean';
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isOutcome(value: unknown): value is TaskExecutionOutcome {
  const row = objectOf(value);
  if (!row) return false;
  return typeof row.success === 'boolean'
    && typeof row.uncertain === 'boolean'
    && isFiniteNumber(row.durationMs)
    && typeof row.output === 'string'
    && isStringOrNull(row.error)
    && (row.failureCode === undefined || typeof row.failureCode === 'string')
    && isStringOrNull(row.message)
    && isStringOrNull(row.level)
    && isStringOrNull(row.qrText)
    && isStringOrNull(row.qrImageDataUrl)
    && isStringOrNull(row.imageDataUrl)
    && (row.statusPatch === null || isStringRecord(row.statusPatch))
    && (row.patchForm === null || !!objectOf(row.patchForm))
    && typeof row.storageUpdated === 'boolean';
}

function isJob(value: unknown): value is TaskJob {
  const row = objectOf(value);
  return !!row
    && typeof row.id === 'string' && row.id.length > 0
    && typeof row.pluginId === 'string'
    && typeof row.name === 'string'
    && typeof row.cronExpression === 'string'
    && typeof row.timezone === 'string'
    && isFiniteNumber(row.timeoutSeconds)
    && (row.proxyId === undefined || typeof row.proxyId === 'string')
    && typeof row.enabled === 'boolean'
    && !!objectOf(row.values)
    && isBooleanRecord(row.savedSecrets)
    && isStringRecord(row.statusSummary)
    && isNullableNumber(row.nextRunAt)
    && isNullableNumber(row.lastRunAt)
    && (row.lastStatus === null || typeof row.lastStatus === 'string')
    && isNullableNumber(row.lastDurationMs)
    && (row.lastError === null || typeof row.lastError === 'string')
    && (row.lastFailureCode === undefined || row.lastFailureCode === null || typeof row.lastFailureCode === 'string')
    && isFiniteNumber(row.createdAt)
    && isFiniteNumber(row.updatedAt);
}

function isRun(value: unknown): value is TaskJobRun {
  const row = objectOf(value);
  return !!row
    && isFiniteNumber(row.id)
    && typeof row.jobId === 'string'
    && typeof row.triggerType === 'string'
    && typeof row.triggerLabel === 'string'
    && typeof row.status === 'string'
    && isFiniteNumber(row.startedAt)
    && isNullableNumber(row.finishedAt)
    && isNullableNumber(row.durationMs)
    && typeof row.output === 'string'
    && (row.error === null || typeof row.error === 'string')
    && (row.failureCode === undefined || typeof row.failureCode === 'string');
}

async function requestData(path: string, init: RequestInit, signal?: AbortSignal): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init, credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new Error('Task plugin request failed');
  }
  if (response.status === 401) handleUnauthorized();
  let payload: Record<string, unknown> | undefined;
  try {
    payload = objectOf(await response.json());
  } catch {
    payload = undefined;
  }
  if (!response.ok || payload?.success !== true) {
    const detail = typeof payload?.error === 'string' && payload.error
      ? payload.error
      : `Task plugin request failed (${response.status})`;
    throw Object.assign(new Error(detail), { status: response.status });
  }
  const data = objectOf(payload.data);
  if (!data) throw new Error('Invalid task plugin response');
  return data;
}

function jsonInit(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', body?: unknown): RequestInit {
  return {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
  };
}

export async function listTaskPlugins(signal?: AbortSignal): Promise<TaskPlugin[]> {
  const data = await requestData(PLUGINS_PATH, { method: 'GET', headers: authHeaders() }, signal);
  if (!Array.isArray(data.plugins) || !data.plugins.every(isPlugin)) {
    throw new Error('Invalid task plugin list');
  }
  return data.plugins;
}

/** Full `GET /api/task-plugins` payload (A2A `{plugins, store, updates}` + `proxy_supported`). */
export async function getTaskPluginsPayload(signal?: AbortSignal): Promise<TaskPluginsPayload> {
  const data = await requestData(PLUGINS_PATH, { method: 'GET', headers: authHeaders() }, signal);
  if (!Array.isArray(data.plugins) || !data.plugins.every(isPlugin)) {
    throw new Error('Invalid task plugin list');
  }
  if (data.drafts !== undefined && (!Array.isArray(data.drafts) || !data.drafts.every(isDraft))) {
    throw new Error('Invalid task plugin drafts');
  }
  if (data.installs !== undefined && (!Array.isArray(data.installs) || !data.installs.every(isInstallState))) {
    throw new Error('Invalid task plugin install states');
  }
  const store = Array.isArray(data.store) ? data.store.filter(objectOf) : [];
  const updates = Array.isArray(data.updates) ? data.updates.filter(objectOf) : [];
  return {
    plugins: data.plugins,
    drafts: Array.isArray(data.drafts) ? data.drafts : [],
    installs: Array.isArray(data.installs) ? data.installs : [],
    store,
    updates,
    proxySupported: data.proxy_supported === true,
    previewSupported: data.preview_supported === true,
    previewReason: typeof data.preview_reason === 'string' ? data.preview_reason : undefined,
  };
}

/** Full `GET /api/task-jobs` payload (A2A `{jobs, proxies}` + `proxy_supported`). */
export async function getTaskJobsPayload(signal?: AbortSignal): Promise<TaskJobsPayload> {
  const data = await requestData(JOBS_PATH, { method: 'GET', headers: authHeaders() }, signal);
  if (!Array.isArray(data.jobs) || !data.jobs.every(isJob)) {
    throw new Error('Invalid task job list');
  }
  return {
    jobs: data.jobs,
    proxies: Array.isArray(data.proxies)
      ? data.proxies.flatMap((item) => {
        const row = objectOf(item);
        return row && typeof row.id === 'string' && typeof row.name === 'string'
          && row.id.length > 0 && row.id.length <= 128 && row.name.length <= 256
          ? [{ id: row.id, name: row.name }]
          : [];
      })
      : [],
    proxySupported: data.proxy_supported === true,
  };
}

/** `POST /api/task-jobs/cron-preview`: validity, next run and the next runs. */
export async function previewTaskCron(
  cronExpression: string,
  timezone: string,
  signal?: AbortSignal,
): Promise<TaskCronPreview> {
  const data = await requestData(
    `${JOBS_PATH}/cron-preview`,
    jsonInit('POST', { cronExpression, timezone }),
    signal,
  );
  if (typeof data.valid !== 'boolean') throw new Error('Invalid cron preview response');
  return {
    valid: data.valid,
    nextRunAt: isNullableNumber(data.nextRunAt) ? data.nextRunAt : null,
    nextRuns: Array.isArray(data.nextRuns)
      ? data.nextRuns.filter(isFiniteNumber)
      : undefined,
    error: typeof data.error === 'string' ? data.error : undefined,
  };
}

/** `PATCH /api/task-jobs/:id`: toggle enabled and/or set an (empty) proxyId. */
export async function patchTaskJob(id: string, patch: TaskJobPatch): Promise<TaskJob> {
  const data = await requestData(`${JOBS_PATH}/${encodeURIComponent(id)}`, jsonInit('PATCH', patch));
  if (!isJob(data.job)) throw new Error('Invalid task job response');
  return data.job;
}

/** `POST /api/task-jobs/:id/stop`: request cooperative stop of a running job. */
export async function stopTaskJob(id: string): Promise<void> {
  await requestData(`${JOBS_PATH}/${encodeURIComponent(id)}/stop`, jsonInit('POST', {}));
}

/** `POST /api/task-jobs/:id/duplicate`: clone job config without secrets/storage. */
export async function duplicateTaskJob(id: string): Promise<TaskJob> {
  const data = await requestData(`${JOBS_PATH}/${encodeURIComponent(id)}/duplicate`, jsonInit('POST', {}));
  if (!isJob(data.job)) throw new Error('Invalid task job response');
  return data.job;
}

export async function listTaskJobs(signal?: AbortSignal): Promise<TaskJob[]> {
  const data = await requestData(JOBS_PATH, { method: 'GET', headers: authHeaders() }, signal);
  if (!Array.isArray(data.jobs) || !data.jobs.every(isJob)) {
    throw new Error('Invalid task job list');
  }
  return data.jobs;
}

export async function listTaskJobRuns(jobId: string, limit: number, signal?: AbortSignal): Promise<TaskJobRun[]> {
  const path = `${JOBS_PATH}/${encodeURIComponent(jobId)}/runs?limit=${encodeURIComponent(String(limit))}`;
  const data = await requestData(path, { method: 'GET', headers: authHeaders() }, signal);
  if (!Array.isArray(data.runs) || !data.runs.every(isRun)) {
    throw new Error('Invalid task run list');
  }
  return data.runs;
}

export async function createTaskJob(input: TaskJobInput): Promise<TaskJob> {
  const data = await requestData(JOBS_PATH, jsonInit('POST', input));
  if (!isJob(data.job)) throw new Error('Invalid task job response');
  return data.job;
}

export async function updateTaskJob(id: string, input: TaskJobInput): Promise<TaskJob> {
  const data = await requestData(`${JOBS_PATH}/${encodeURIComponent(id)}`, jsonInit('PUT', input));
  if (!isJob(data.job)) throw new Error('Invalid task job response');
  return data.job;
}

export async function setTaskJobEnabled(id: string, enabled: boolean): Promise<TaskJob> {
  const data = await requestData(`${JOBS_PATH}/${encodeURIComponent(id)}`, jsonInit('PATCH', { enabled }));
  if (!isJob(data.job)) throw new Error('Invalid task job response');
  return data.job;
}

export async function deleteTaskJob(id: string): Promise<void> {
  await requestData(`${JOBS_PATH}/${encodeURIComponent(id)}`, jsonInit('DELETE'));
}

function parseOutcomePayload(data: Record<string, unknown>): TaskJobOutcome {
  if (!isOutcome(data.outcome)) throw new Error('Invalid task outcome response');
  if (data.job === null || data.job === undefined) return { outcome: data.outcome, job: null };
  if (!isJob(data.job)) throw new Error('Invalid task job response');
  return { outcome: data.outcome, job: data.job };
}

export async function runTaskJob(id: string): Promise<TaskJobOutcome> {
  const data = await requestData(`${JOBS_PATH}/${encodeURIComponent(id)}/run`, jsonInit('POST'));
  return parseOutcomePayload(data);
}

export async function triggerTaskJobAction(
  id: string,
  actionId: string,
  values?: Record<string, unknown>,
): Promise<TaskJobOutcome> {
  const body: Record<string, unknown> = { actionId };
  if (values !== undefined) body.values = values;
  const data = await requestData(`${JOBS_PATH}/${encodeURIComponent(id)}/action`, jsonInit('POST', body));
  return parseOutcomePayload(data);
}

export async function clearTaskJobRuns(id: string): Promise<void> {
  await requestData(`${JOBS_PATH}/${encodeURIComponent(id)}/runs`, jsonInit('DELETE'));
}

/** `POST /api/task-plugins/parse`: read-only header parse + normalization. */
export async function parseTaskPluginScript(rawScript: string, signal?: AbortSignal): Promise<TaskScriptParseResult> {
  const data = await requestData(`${PLUGINS_PATH}/parse`, jsonInit('POST', { rawScript }), signal);
  // 后端 /parse 序列化的是 TaskPluginView（脚本头部元数据），不携带已安装运行态字段；
  // 补齐诚实默认值后再走统一 isPlugin 校验，避免「未安装草稿解析」被误当成非法响应。
  const rawPlugin = objectOf(data.plugin);
  const pluginCandidate = rawPlugin
    ? {
      ...rawPlugin,
      runtimeReady: typeof rawPlugin.runtimeReady === 'boolean' ? rawPlugin.runtimeReady : false,
      archiveSha256: typeof rawPlugin.archiveSha256 === 'string' ? rawPlugin.archiveSha256 : '',
      moduleSha256: typeof rawPlugin.moduleSha256 === 'string' ? rawPlugin.moduleSha256 : '',
      notifyChannel: typeof rawPlugin.notifyChannel === 'string' ? rawPlugin.notifyChannel : 'not_configured',
      captchaChannel: typeof rawPlugin.captchaChannel === 'string' ? rawPlugin.captchaChannel : 'not_configured',
    }
    : data.plugin;
  if (!isPlugin(pluginCandidate) || typeof data.rawScript !== 'string') {
    throw new Error('Invalid task plugin parse response');
  }
  return { plugin: pluginCandidate, rawScript: data.rawScript };
}

export type TaskPluginPreviewResult = {
  outcome: TaskExecutionOutcome;
  storage: Record<string, string>;
};

/**
 * `POST /api/task-plugins/preview`: sandbox trial-run of an unsaved draft script
 * (header + body). Never installs, approves or persists anything; no real
 * notification or captcha channel is used.
 */
export async function previewTaskPlugin(
  rawScript: string,
  actionId: string | null,
  values: Record<string, unknown>,
  storage?: Record<string, string>,
): Promise<TaskPluginPreviewResult> {
  const body: Record<string, unknown> = {
    rawScript,
    actionId: actionId ?? null,
    values,
  };
  if (storage && Object.keys(storage).length > 0) body.storage = storage;
  const data = await requestData(`${PLUGINS_PATH}/preview`, jsonInit('POST', body));
  if (!isOutcome(data.outcome)) throw new Error('Invalid task preview response');
  const rawStorage = objectOf(data.storage);
  const storageOut: Record<string, string> = {};
  if (rawStorage) {
    for (const [key, value] of Object.entries(rawStorage)) {
      if (typeof value === 'string') storageOut[key] = value;
    }
  }
  return { outcome: data.outcome, storage: storageOut };
}

function parseDraftPayload(data: Record<string, unknown>, key: 'plugin' | 'draft'): TaskPluginDraft {
  const value = data[key];
  if (!isDraft(value)) throw new Error('Invalid task plugin draft response');
  return value;
}

/** `POST /api/task-plugins/import`: store a single-file script as a disabled draft. */
export async function importTaskPluginDraft(rawScript: string): Promise<TaskPluginDraft> {
  const data = await requestData(`${PLUGINS_PATH}/import`, jsonInit('POST', { rawScript }));
  return parseDraftPayload(data, 'plugin');
}

/** `PATCH /api/task-plugins/:id`: patch an installed task plugin's `enabled` / permission flags. */
export async function patchTaskPlugin(
  id: string,
  patch: { enabled?: boolean; notifyAllowed?: boolean; captchaAllowed?: boolean },
): Promise<TaskPlugin> {
  const data = await requestData(`${PLUGINS_PATH}/${encodeURIComponent(id)}`, jsonInit('PATCH', patch));
  if (!isPlugin(data.plugin)) throw new Error('Invalid task plugin patch response');
  return data.plugin;
}

/** `PATCH /api/task-plugins/:id` `{enabled}`：启停已安装任务插件（经插件中心生命周期持久化）。 */
export async function patchTaskPluginEnabled(id: string, enabled: boolean): Promise<TaskPlugin> {
  return patchTaskPlugin(id, { enabled });
}

/** 任务插件正在等待管理台作答的人机验证请求（`GET /api/plugin-captcha/pending`）。 */
export type TaskCaptchaRequest = {
  id: string;
  options: unknown;
  createdAtMs: number;
};

export async function getPendingTaskCaptchas(signal?: AbortSignal): Promise<TaskCaptchaRequest[]> {
  const data = await requestData('/api/plugin-captcha/pending', { method: 'GET', headers: authHeaders() }, signal);
  const rows = Array.isArray(data.requests) ? data.requests : [];
  return rows.flatMap((item) => {
    const row = objectOf(item);
    if (!row || typeof row.id !== 'string' || !row.id || typeof row.createdAtMs !== 'number') return [];
    return [{ id: row.id, options: row.options ?? null, createdAtMs: row.createdAtMs }];
  });
}

/** `POST /api/plugin-captcha/complete`：把答案交给等待中的任务；未知或已结束的请求返回 false。 */
export async function completeTaskCaptcha(id: string, solution: unknown): Promise<boolean> {
  const data = await requestData('/api/plugin-captcha/complete', jsonInit('POST', { id, solution }));
  return data.completed === true;
}

/** `PUT /api/task-plugins/:id`: edit a disabled draft; stale expectedRevision → 409. */
export async function updateTaskPluginDraft(
  id: string,
  rawScript: string,
  expectedRevision?: number,
): Promise<TaskPluginDraft> {
  const body: Record<string, unknown> = { rawScript };
  if (expectedRevision !== undefined) body.expectedRevision = expectedRevision;
  const data = await requestData(`${PLUGINS_PATH}/${encodeURIComponent(id)}`, jsonInit('PUT', body));
  return parseDraftPayload(data, 'plugin');
}

/** `GET /api/task-plugins/:id/draft`: draft detail including the active version raw script. */
export async function getTaskPluginDraft(id: string, signal?: AbortSignal): Promise<TaskPluginDraft> {
  const data = await requestData(
    `${PLUGINS_PATH}/${encodeURIComponent(id)}/draft`,
    { method: 'GET', headers: authHeaders() },
    signal,
  );
  const draft = parseDraftPayload(data, 'draft');
  if (typeof draft.rawScript !== 'string') throw new Error('Invalid task plugin draft detail');
  return draft;
}

/** `DELETE /api/task-plugins/:id`: delete a disabled draft only. */
export async function deleteTaskPluginDraft(id: string): Promise<void> {
  await requestData(`${PLUGINS_PATH}/${encodeURIComponent(id)}`, jsonInit('DELETE'));
}

type TaskExportOrigin = 'installed' | 'draft';

function exportQuery(version?: string, origin?: TaskExportOrigin): string {
  const query = new URLSearchParams();
  if (version) query.set('version', version);
  if (origin) query.set('draft', String(origin === 'draft'));
  const params = query.toString();
  return params ? '?' + params : '';
}

/** `GET /api/task-plugins/:id/export`: script header + body only (no secrets/results). */
export async function exportTaskPlugin(id: string, version?: string, origin?: TaskExportOrigin): Promise<TaskPluginExport> {
  const query = exportQuery(version, origin);
  const data = await requestData(
    `${PLUGINS_PATH}/${encodeURIComponent(id)}/export${query}`,
    { method: 'GET', headers: authHeaders() },
  );
  if (!isExport(data) || !data.content || (version && data.version !== version)
      || (origin && data.draft !== (origin === 'draft'))) {
    throw new Error('Invalid task plugin export response');
  }
  return data;
}

/** `GET /api/task-plugins/:id/export-zip`: re-importable ZIP package (no secrets/results). */
export async function exportTaskPluginZip(
  id: string,
  version?: string,
  signal?: AbortSignal,
  origin?: TaskExportOrigin,
): Promise<TaskPluginExportZip> {
  const query = exportQuery(version, origin);
  const data = await requestData(
    `${PLUGINS_PATH}/${encodeURIComponent(id)}/export-zip${query}`,
    { method: 'GET', headers: authHeaders(), signal },
  );
  if (typeof data.filename !== 'string' || !data.filename
      || typeof data.zipBase64 !== 'string' || !data.zipBase64
      || !Number.isSafeInteger(data.size) || Number(data.size) <= 0
      || typeof data.version !== 'string' || !data.version || (version && data.version !== version)
      || (origin && data.draft !== (origin === 'draft'))) {
    throw new Error('Invalid task plugin zip export response');
  }
  return {
    filename: data.filename,
    zipBase64: data.zipBase64,
    size: Number(data.size),
    version: data.version,
    draft: typeof data.draft === 'boolean' ? data.draft : undefined,
  };
}

/** `POST /api/task-plugins/:id/versions/:version/activate`: set the active draft version. */
export async function activateTaskPluginDraftVersion(id: string, version: string): Promise<TaskPluginDraft> {
  const data = await requestData(
    `${PLUGINS_PATH}/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/activate`,
    jsonInit('POST', {}),
  );
  return parseDraftPayload(data, 'plugin');
}

/** `DELETE /api/task-plugins/:id/versions/:version`: drop a draft version (last one → 409). */
export async function deleteTaskPluginDraftVersion(id: string, version: string): Promise<TaskPluginDraft> {
  const data = await requestData(
    `${PLUGINS_PATH}/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}`,
    jsonInit('DELETE'),
  );
  return parseDraftPayload(data, 'plugin');
}

/** `GET /api/task-jobs/:id/template`: schedule template without values/secrets/results. */
export async function exportTaskJobTemplate(jobId: string): Promise<TaskJobTemplateExport> {
  const data = await requestData(
    `${JOBS_PATH}/${encodeURIComponent(jobId)}/template`,
    { method: 'GET', headers: authHeaders() },
  );
  if (typeof data.filename !== 'string' || typeof data.content !== 'string' || !objectOf(data.template)) {
    throw new Error('Invalid task job template export response');
  }
  return { filename: data.filename, content: data.content, template: data.template as TaskJobTemplate };
}

/** `POST /api/task-jobs/template/validate`: validate an imported template + plugin availability. */
export async function validateTaskJobTemplate(template: TaskJobTemplate): Promise<TaskJobTemplateValidation> {
  const data = await requestData(`${JOBS_PATH}/template/validate`, jsonInit('POST', template));
  const plugin = objectOf(data.plugin);
  const draft = objectOf(data.draft);
  if (data.valid !== true || !objectOf(data.template) || !plugin || !draft
      || typeof plugin.pluginId !== 'string' || typeof plugin.state !== 'string'
      || typeof plugin.available !== 'boolean' || typeof plugin.runtimeReady !== 'boolean'
      || typeof draft.pluginId !== 'string' || typeof draft.cronExpression !== 'string'
      || typeof draft.timezone !== 'string' || !isFiniteNumber(draft.timeoutSeconds)) {
    throw new Error('Invalid task job template validation response');
  }
  return {
    valid: true,
    template: data.template as TaskJobTemplate,
    plugin: plugin as TaskJobTemplateValidation['plugin'],
    versionMismatch: data.versionMismatch === true,
    draft: draft as TaskJobTemplateValidation['draft'],
  };
}

export type InstalledScriptUpdateOutcome = {
  id: string;
  name: string;
  current: string;
  latest: string;
  sourceLabel: string;
  available: boolean;
  error: string | null;
};

/**
 * `POST /api/plugins/scripts/update-check`: evaluate every installed QuickJS
 * task script against the current catalog snapshots. Read-only — nothing is
 * approved or installed. Per-script assessment failures are surfaced in `error`.
 */
export async function checkInstalledScriptUpdates(signal?: AbortSignal): Promise<InstalledScriptUpdateOutcome[]> {
  const data = await requestData(SCRIPTS_UPDATE_CHECK_PATH, jsonInit('POST', {}), signal);
  if (!Array.isArray(data.outcomes)) throw new Error('Invalid script update-check response');
  return data.outcomes.map((row) => {
    if (typeof row !== 'object' || row === null) throw new Error('Invalid script update-check row');
    const item = row as Record<string, unknown>;
    if (typeof item.id !== 'string' || typeof item.current !== 'string'
        || typeof item.latest !== 'string' || typeof item.available !== 'boolean') {
      throw new Error('Invalid script update-check row');
    }
    return {
      id: item.id,
      name: typeof item.name === 'string' ? item.name : item.id,
      current: item.current,
      latest: item.latest,
      sourceLabel: typeof item.source_label === 'string' ? item.source_label : '',
      available: item.available,
      error: typeof item.error === 'string' ? item.error : null,
    };
  });
}
