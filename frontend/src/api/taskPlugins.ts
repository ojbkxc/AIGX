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
  /** A2A v3.7.4 parity fields (optional: AIGX lists only enabled approved plugins). */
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
  createdAt: number;
  updatedAt: number;
};

/** `GET /api/task-plugins` payload, keeping A2A's `{plugins, store, updates}` shape. */
export type TaskPluginsPayload = {
  plugins: TaskPlugin[];
  store: { id?: string; name?: string; installed?: boolean }[];
  updates: { id?: string; latest?: string }[];
  /** True only when the deployment supports task proxy selection (AIGX: false). */
  proxySupported: boolean;
};

/** `GET /api/task-jobs` payload, keeping A2A's `{jobs, proxies}` shape. */
export type TaskJobsPayload = {
  jobs: TaskJob[];
  proxies: unknown[];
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
  const store = Array.isArray(data.store) ? data.store.filter(objectOf) : [];
  const updates = Array.isArray(data.updates) ? data.updates.filter(objectOf) : [];
  return {
    plugins: data.plugins,
    store,
    updates,
    proxySupported: data.proxy_supported === true,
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
    proxies: Array.isArray(data.proxies) ? data.proxies : [],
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
