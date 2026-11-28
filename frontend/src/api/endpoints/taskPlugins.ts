/**
 * 定时任务类插件端点（`/api/task-plugins*` + `/api/task-jobs*`）。
 *
 * 契约锚点：Agent2API v3.6.1 `api/task_plugins.rs` / `api/task_jobs.rs`
 * （见 a2a-361-updates.md §3.1.3）。AIGX 后端 task-plugin-core 尚未合并时，
 * 这些端点会返回 404；页面按「后端未就绪」降级，不造假数据。
 *
 * 与 `endpoints/plugins.ts` 里 Wasm 提供商插件、Magpie 脚本插件是**三套独立
 * 体系**，方法名统一以 Task 前缀区分，避免与既有 `api.*Plugin*` 混淆。
 */
import type { ApiResponse } from '@/types';
import type {
  SandboxOutcome,
  TaskCronPreview,
  TaskJob,
  TaskJobRun,
  TaskJobsPayload,
  TaskPlugin,
  TaskPluginExport,
  TaskPluginsPayload,
  TaskPreviewResult,
} from '@/types/task-plugins';
import { API_BASE, request } from '../client';

/** 任务实例保存体（create/update 共用；clearSecrets 用于清空已加密字段） */
export interface TaskJobInput {
  pluginId: string;
  name: string;
  cronExpression: string;
  timezone: string;
  timeoutSeconds: number;
  proxyId: string;
  enabled: boolean;
  values: Record<string, unknown>;
  clearSecrets?: string[];
}

export const endpoints = {
  // ── 定时任务插件 ─────────────────────────────────────────────
  /** 插件列表 + 官方商店条目 + 可更新项 */
  listTaskPlugins: (): Promise<ApiResponse<TaskPluginsPayload>> =>
    request<ApiResponse<TaskPluginsPayload>>('GET', `${API_BASE}/task-plugins`),
  /** 新建本地插件（body 为插件对象，或 { rawScript }） */
  createTaskPlugin: (
    body: Partial<TaskPlugin> | { rawScript: string },
  ): Promise<ApiResponse<{ plugin: TaskPlugin }>> =>
    request<ApiResponse<{ plugin: TaskPlugin }>>('POST', `${API_BASE}/task-plugins`, body),
  /** 覆盖更新本地插件 */
  updateTaskPlugin: (
    id: string,
    body: Partial<TaskPlugin> | { rawScript: string },
  ): Promise<ApiResponse<{ plugin: TaskPlugin }>> =>
    request<ApiResponse<{ plugin: TaskPlugin }>>(
      'PUT',
      `${API_BASE}/task-plugins/${encodeURIComponent(id)}`,
      body,
    ),
  /** 启停 / 通知授权（PATCH） */
  patchTaskPlugin: (
    id: string,
    patch: { enabled?: boolean; notifyAllowed?: boolean },
  ): Promise<ApiResponse<{ plugin: TaskPlugin }>> =>
    request<ApiResponse<{ plugin: TaskPlugin }>>(
      'PATCH',
      `${API_BASE}/task-plugins/${encodeURIComponent(id)}`,
      patch,
    ),
  /** 卸载插件（任务配置与历史保留） */
  deleteTaskPlugin: (id: string): Promise<ApiResponse<{ deleted: string }>> =>
    request<ApiResponse<{ deleted: string }>>(
      'DELETE',
      `${API_BASE}/task-plugins/${encodeURIComponent(id)}`,
    ),
  /** 导入：ZIP 走 zipBase64，单文件走 rawScript */
  importTaskPlugin: (
    body: { zipBase64: string } | { rawScript: string },
  ): Promise<ApiResponse<{ plugin: TaskPlugin }>> =>
    request<ApiResponse<{ plugin: TaskPlugin }>>('POST', `${API_BASE}/task-plugins/import`, body),
  /** 从官方商店安装 */
  installTaskPluginFromStore: (id: string): Promise<ApiResponse<{ plugin: TaskPlugin }>> =>
    request<ApiResponse<{ plugin: TaskPlugin }>>('POST', `${API_BASE}/task-plugins/install-store`, {
      id,
    }),
  /** 解析单文件脚本（返回规范化后的插件与单文件文本） */
  parseTaskPluginScript: (
    rawScript: string,
  ): Promise<ApiResponse<{ plugin: TaskPlugin; rawScript: string }>> =>
    request<ApiResponse<{ plugin: TaskPlugin; rawScript: string }>>(
      'POST',
      `${API_BASE}/task-plugins/parse`,
      { rawScript },
    ),
  /** 编辑器试跑（沙箱内真实执行 onAction / onSchedule，不外发通知） */
  previewTaskPlugin: (body: {
    plugin: Partial<TaskPlugin> | { rawScript: string };
    actionId?: string;
    values?: Record<string, unknown>;
    proxyId?: string;
    storage?: Record<string, string>;
  }): Promise<ApiResponse<TaskPreviewResult>> =>
    request<ApiResponse<TaskPreviewResult>>('POST', `${API_BASE}/task-plugins/preview`, body),
  /** 导出干净单文件（不含任何已填密钥） */
  exportTaskPlugin: (id: string): Promise<ApiResponse<TaskPluginExport>> =>
    request<ApiResponse<TaskPluginExport>>(
      'GET',
      `${API_BASE}/task-plugins/${encodeURIComponent(id)}/export`,
    ),

  // ── 定时任务实例 ─────────────────────────────────────────────
  listTaskJobs: (): Promise<ApiResponse<TaskJobsPayload>> =>
    request<ApiResponse<TaskJobsPayload>>('GET', `${API_BASE}/task-jobs`),
  createTaskJob: (input: TaskJobInput): Promise<ApiResponse<{ job: TaskJob }>> =>
    request<ApiResponse<{ job: TaskJob }>>('POST', `${API_BASE}/task-jobs`, input),
  updateTaskJob: (id: string, input: TaskJobInput): Promise<ApiResponse<{ job: TaskJob }>> =>
    request<ApiResponse<{ job: TaskJob }>>(
      'PUT',
      `${API_BASE}/task-jobs/${encodeURIComponent(id)}`,
      input,
    ),
  /** 仅改启停 / 代理（PATCH） */
  patchTaskJob: (
    id: string,
    patch: { enabled?: boolean; proxyId?: string },
  ): Promise<ApiResponse<{ job: TaskJob }>> =>
    request<ApiResponse<{ job: TaskJob }>>(
      'PATCH',
      `${API_BASE}/task-jobs/${encodeURIComponent(id)}`,
      patch,
    ),
  deleteTaskJob: (id: string): Promise<ApiResponse<{ deleted: string }>> =>
    request<ApiResponse<{ deleted: string }>>(
      'DELETE',
      `${API_BASE}/task-jobs/${encodeURIComponent(id)}`,
    ),
  /** 立即运行（同步执行，返回本次 outcome） */
  runTaskJobNow: (id: string): Promise<ApiResponse<{ outcome: SandboxOutcome; job?: TaskJob }>> =>
    request<ApiResponse<{ outcome: SandboxOutcome; job?: TaskJob }>>(
      'POST',
      `${API_BASE}/task-jobs/${encodeURIComponent(id)}/run`,
      {},
    ),
  stopTaskJob: (id: string): Promise<ApiResponse<{ stopped: boolean }>> =>
    request<ApiResponse<{ stopped: boolean }>>(
      'POST',
      `${API_BASE}/task-jobs/${encodeURIComponent(id)}/stop`,
      {},
    ),
  duplicateTaskJob: (id: string): Promise<ApiResponse<{ job: TaskJob }>> =>
    request<ApiResponse<{ job: TaskJob }>>(
      'POST',
      `${API_BASE}/task-jobs/${encodeURIComponent(id)}/duplicate`,
      {},
    ),
  /** 自定义按钮（onAction） */
  triggerTaskJobAction: (
    id: string,
    body: { actionId: string; values?: Record<string, unknown>; proxyId?: string },
  ): Promise<ApiResponse<{ outcome: SandboxOutcome; job?: TaskJob }>> =>
    request<ApiResponse<{ outcome: SandboxOutcome; job?: TaskJob }>>(
      'POST',
      `${API_BASE}/task-jobs/${encodeURIComponent(id)}/action`,
      body,
    ),
  listTaskJobRuns: (id: string, limit = 50): Promise<ApiResponse<{ runs: TaskJobRun[] }>> =>
    request<ApiResponse<{ runs: TaskJobRun[] }>>(
      'GET',
      `${API_BASE}/task-jobs/${encodeURIComponent(id)}/runs?limit=${limit}`,
    ),
  clearTaskJobRuns: (id: string): Promise<ApiResponse<{ cleared: boolean }>> =>
    request<ApiResponse<{ cleared: boolean }>>(
      'DELETE',
      `${API_BASE}/task-jobs/${encodeURIComponent(id)}/runs`,
    ),
  /** 校验 5 段 Cron（返回未来 3 次运行时间） */
  validateTaskCron: (
    cronExpression: string,
    timezone: string,
  ): Promise<ApiResponse<{ nextRuns: number[] }>> =>
    request<ApiResponse<{ nextRuns: number[] }>>('POST', `${API_BASE}/task-jobs/validate-cron`, {
      cronExpression,
      timezone,
    }),
  /** Cron 预览：非法表达式以 `{valid:false,error}` 正常返回（非 HTTP 错误） */
  previewTaskCron: (
    cronExpression: string,
    timezone: string,
  ): Promise<ApiResponse<TaskCronPreview>> =>
    request<ApiResponse<TaskCronPreview>>('POST', `${API_BASE}/task-jobs/cron-preview`, {
      cronExpression,
      timezone,
    }),
};
