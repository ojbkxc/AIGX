/**
 * 插件包 `tasks.v1` 任务（`/api/plugins/tasks`、`/api/plugins/tasks/run`）。
 *
 * 只返回已启用且声明 `tasks.v1` 的 WASM 插件通过 `tasks.list` 声明的任务；
 * AIGX 不支持按账号或后台执行（`account`/`background`），请求里不会带。
 */
import { request } from './client';

export type PluginPackTaskDefinition = {
  id: string;
  label: string;
  enabled: boolean;
  times: string[];
  intervalMs: number | null;
  utcOffsetMinutes: number;
  checkin: boolean;
};

export type PluginPackTaskRow = {
  provider: string;
  providerLabel: string;
  category: string;
  providerLevel: boolean;
  task: PluginPackTaskDefinition;
  settings: unknown;
};

export type PluginPackTasksPayload = {
  tasks: PluginPackTaskRow[];
  errors: { provider: string; message: string }[];
};

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function parseTaskRow(value: unknown): PluginPackTaskRow | undefined {
  const row = objectOf(value);
  const task = objectOf(row?.task);
  if (!row || !task) return undefined;
  if (typeof row.provider !== 'string' || !row.provider) return undefined;
  if (typeof task.id !== 'string' || !task.id || typeof task.label !== 'string') return undefined;
  const times = Array.isArray(task.times) ? task.times.filter((item): item is string => typeof item === 'string') : [];
  return {
    provider: row.provider,
    providerLabel: typeof row.providerLabel === 'string' ? row.providerLabel : row.provider,
    category: typeof row.category === 'string' ? row.category : 'other',
    providerLevel: row.providerLevel === true,
    task: {
      id: task.id,
      label: task.label,
      enabled: task.enabled === true,
      times,
      intervalMs: typeof task.intervalMs === 'number' ? task.intervalMs : null,
      utcOffsetMinutes: typeof task.utcOffsetMinutes === 'number' ? task.utcOffsetMinutes : 480,
      checkin: task.checkin === true,
    },
    settings: row.settings ?? null,
  };
}

export function parsePluginPackTasks(data: Record<string, unknown>): PluginPackTasksPayload {
  const tasks = Array.isArray(data.tasks)
    ? data.tasks.flatMap((item) => {
      const parsed = parseTaskRow(item);
      return parsed ? [parsed] : [];
    })
    : [];
  const errors = Array.isArray(data.errors)
    ? data.errors.flatMap((item) => {
      const row = objectOf(item);
      return row && typeof row.provider === 'string' && typeof row.message === 'string'
        ? [{ provider: row.provider, message: row.message }]
        : [];
    })
    : [];
  return { tasks, errors };
}

export async function listPluginPackTasks(signal?: AbortSignal): Promise<PluginPackTasksPayload> {
  const payload = await request<{ success?: boolean; data?: Record<string, unknown> }>(
    'GET', '/api/plugins/tasks', null, { signal },
  );
  const data = objectOf(payload?.data);
  if (!data) throw new Error('Invalid plugin pack tasks response');
  return parsePluginPackTasks(data);
}

export async function runPluginPackTask(
  provider: string,
  task: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; result: unknown }> {
  const payload = await request<{ success?: boolean; data?: Record<string, unknown> }>(
    'POST', '/api/plugins/tasks/run', { provider, task }, { signal },
  );
  const data = objectOf(payload?.data);
  if (!data) throw new Error('Invalid plugin pack task run response');
  return { ok: data.ok === true, result: data.result ?? null };
}
