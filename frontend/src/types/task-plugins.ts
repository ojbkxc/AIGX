/**
 * 定时任务类插件（Scheduled Task Plugin）前端类型。
 *
 * 契约来源：Agent2API v3.6.1 `core/task_plugins/types.rs`（serde rename_all =
 * camelCase）与 `api/task_plugins.rs` / `api/task_jobs.rs`；字段协议见
 * `docs/task-plugins.md` §2 与 a2a-361-updates.md §3.1.4。
 *
 * 独立成文件（不改 `types/index.ts`）：该文件正被其他并行任务编辑，避免共享
 * 大文件互卷。
 */

/** 8 种原生控件类型（§3.1.4） */
export type TaskFieldType =
  | 'text'
  | 'password'
  | 'textarea'
  | 'number'
  | 'switch'
  | 'select'
  | 'segmented'
  | 'multiselect';

export interface TaskFieldOption {
  value: string;
  label: string;
}

/** 条件显隐：仅当 `values[when.key] === when.equals` 时显示 */
export interface TaskFieldCondition {
  key: string;
  equals: string;
}

export interface TaskFieldDef {
  key: string;
  label: string;
  type: TaskFieldType;
  placeholder?: string;
  description?: string;
  required?: boolean;
  secret?: boolean;
  group?: 'basic' | 'advanced';
  defaultValue?: string | number | boolean | string[] | null;
  min?: number | null;
  max?: number | null;
  unit?: string;
  options?: TaskFieldOption[];
  when?: TaskFieldCondition | null;
}

export type TaskActionVariant = 'default' | 'outline' | 'destructive';
export type TaskActionPlacement = 'footer' | 'inline';

export interface TaskActionDef {
  id: string;
  label: string;
  variant?: TaskActionVariant;
  placement?: TaskActionPlacement;
  attachToField?: string | null;
  confirm?: string | null;
  cooldownSeconds?: number | null;
}

export interface TaskStatusFieldDef {
  key: string;
  label: string;
}

export type TaskPluginSource = 'official' | 'local' | 'third-party';

export interface TaskPlugin {
  id: string;
  name: string;
  description: string;
  version: string;
  source: TaskPluginSource;
  signed: boolean;
  enabled: boolean;
  icon: string;
  defaultCron: string;
  defaultTimezone: string;
  defaultTimeout: number;
  domains: string[];
  declaresNotify: boolean;
  notifyAllowed: boolean;
  fields: TaskFieldDef[];
  actions: TaskActionDef[];
  statusFields: TaskStatusFieldDef[];
  scriptBody: string;
  createdAt: number;
  updatedAt: number;
}

export interface TaskPluginStoreItem {
  id: string;
  name: string;
  description: string;
  version: string | null;
  icon: string | null;
  downloads?: number | null;
  homepage: string | null;
  page: string | null;
  notes: string | null;
  publishedAt: string | null;
  prerelease: boolean;
  requireSigned: boolean;
  installed: boolean;
  updatable: boolean;
  asset: { target: string; url: string; size: number; sha256?: string | null } | null;
}

export interface TaskPluginUpdate {
  id: string;
  current: string;
  latest: string;
  notes?: string | null;
  publishedAt?: string | null;
  prerelease?: boolean;
}

export interface TaskPluginsPayload {
  plugins: TaskPlugin[];
  store: TaskPluginStoreItem[];
  updates: TaskPluginUpdate[];
}

export interface TaskProxyOption {
  id: string;
  name: string;
  protocol: string;
  host: string;
  port: number;
}

export type TaskJobStatus = 'running' | 'success' | 'failed' | null;

export interface TaskJob {
  id: string;
  pluginId: string;
  name: string;
  cronExpression: string;
  timezone: string;
  timeoutSeconds: number;
  proxyId: string;
  enabled: boolean;
  values: Record<string, unknown>;
  savedSecrets: Record<string, boolean>;
  statusSummary: Record<string, string>;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: TaskJobStatus;
  lastDurationMs: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TaskJobsPayload {
  jobs: TaskJob[];
  proxies: TaskProxyOption[];
}

export type TaskRunTrigger = 'schedule' | 'manual' | 'action';

export interface TaskJobRun {
  id: number;
  jobId: string;
  triggerType: TaskRunTrigger;
  triggerLabel: string;
  status: 'running' | 'success' | 'failed';
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  output: string;
  error: string | null;
}

/** 沙箱执行结果（sandbox.rs::SandboxOutcome，camelCase） */
export interface SandboxOutcome {
  success: boolean;
  durationMs: number;
  output: string;
  error?: string | null;
  message?: string | null;
  level?: 'success' | 'info' | 'warning' | 'error' | null;
  qrText?: string | null;
  qrImageDataUrl?: string | null;
  imageDataUrl?: string | null;
  statusPatch?: Record<string, string> | null;
  patchForm?: Record<string, unknown> | null;
}

/** 编辑器试跑返回（api/task_plugins.rs::preview） */
export interface TaskPreviewResult {
  outcome: SandboxOutcome;
  storage: Record<string, string>;
}

/** cron 预览返回（api/task_jobs.rs::cron_preview） */
export interface TaskCronPreview {
  valid: boolean;
  nextRunAt?: number | null;
  nextRuns?: number[];
  error?: string;
}

/** 插件导出返回（GET /api/task-plugins/{id}/export） */
export interface TaskPluginExport {
  filename: string;
  content: string;
}

/** 常见时区候选（与 A2A TASK_TIMEZONES 对齐；也允许手填其它 IANA 时区） */
export const TASK_TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Asia/Hong_Kong',
  'UTC',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/London',
  'Europe/Berlin',
];

/** 常用 Cron 快捷预设（label 为中文 key，渲染时经 t()） */
export const TASK_CRON_PRESETS: Array<{ label: string; cron: string }> = [
  { label: '每天 09:00', cron: '0 9 * * *' },
  { label: '每天 00:05', cron: '5 0 * * *' },
  { label: '每小时', cron: '0 * * * *' },
  { label: '每 15 分钟', cron: '*/15 * * * *' },
  { label: '每周一 09:00', cron: '0 9 * * 1' },
];

/**
 * 按插件 fields 声明生成默认表单值（对齐 A2A `defaultValuesForPlugin`）。
 * secret 字段不回填（后端不会回传明文），由 savedSecrets 单独标记。
 */
export function defaultValuesForPlugin(plugin: TaskPlugin): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const field of plugin.fields) {
    if (field.defaultValue !== undefined && field.defaultValue !== null) {
      values[field.key] = field.defaultValue;
    } else if (field.type === 'switch') {
      values[field.key] = false;
    } else if (field.type === 'multiselect') {
      values[field.key] = [];
    } else if (field.type === 'segmented' && field.options?.length) {
      values[field.key] = field.options[0].value;
    }
  }
  return values;
}
