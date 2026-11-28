/**
 * 定时任务插件的展示辅助（纯函数，无 React）。
 *
 * 时间戳口径：后端 `task_jobs` 表的时间字段统一为**毫秒**（`next_run_at`、
 * `last_run_at`、`started_at` 等，见 A2A `core/task_plugins/store.rs` 写入
 * `now_ms()`）。这里仍做一次「小于 1e11 视为秒」的兜底，避免早期实现按秒落库
 * 时显示成 1970。
 */

import type { TaskJobStatus, TaskProxyOption, TaskRunTrigger } from '../../../types/task-plugins';

/** 毫秒/秒时间戳 → 本地化日期时间；空值显示 — */
export function formatTaskDateTime(ts: number | null | undefined): string {
  if (!ts) return '—';
  const ms = ts < 1e11 ? ts * 1000 : ts;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

/** 执行耗时 → 「850ms」/「1.2s」；空值返回空串 */
export function formatTaskDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** 代理标签：空 = 直连；找到显示「名称 (协议)」；找不到回显原始 id */
export function formatTaskProxyLabel(
  proxyId: string,
  proxies: TaskProxyOption[],
  directLabel: string,
): string {
  if (!proxyId) return directLabel;
  const found = proxies.find((item) => item.id === proxyId);
  return found ? `${found.name} (${found.protocol})` : proxyId;
}

/** 任务最近状态 → i18n key（null = 尚未运行） */
export function taskStatusLabel(status: TaskJobStatus): string {
  if (status === 'running') return '运行中';
  if (status === 'success') return '成功';
  if (status === 'failed') return '失败';
  return '尚未运行';
}

/** 运行记录触发类型 → i18n key */
export function runTriggerLabel(
  trigger: TaskRunTrigger,
  triggerLabel: string,
): string {
  if (trigger === 'schedule') return '定时触发';
  if (trigger === 'manual') return '手动运行';
  return triggerLabel || '按钮操作';
}

/** 下载量（商店条目）→ 紧凑展示；0/缺失返回空串（不显示 0 下载） */
export function formatTaskDownloads(downloads: number | null | undefined): string {
  const n = Number(downloads);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1e8) return `${(n / 1e8).toFixed(1)}亿`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(1)}万`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

/** 字节数 → 「1.2 KB / 3 MB」 */
export function formatTaskBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/** File → base64（不含 data: 前缀），用于 ZIP 导入 */
export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}
