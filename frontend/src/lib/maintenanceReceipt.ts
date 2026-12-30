import type { ApiResponse, MaintenanceDetailView, MaintenanceRunView } from '../types';

export function matchesMaintenanceRun(run: MaintenanceRunView, taskId?: string): boolean {
  return typeof run?.id === 'string' && run.id.trim().length > 0 &&
    typeof run.taskId === 'string' && !!run.taskId && (!taskId || run.taskId === taskId) &&
    Number.isSafeInteger(run.startedAt) && run.startedAt > 0 && run.startedAt <= 8.64e15 &&
    ['running', 'completed', 'partial', 'failed', 'skipped', 'interrupted'].includes(run.status) &&
    [run.refreshed, run.skipped, run.failed, run.total].every(n => Number.isSafeInteger(n) && n >= 0);
}

/** 明细必须命中所查记录。重试产生新记录，且必须关联本次选择的原记录。 */
export function maintenanceReceipt(
  response: ApiResponse<MaintenanceDetailView> | undefined,
  expected: { taskId?: string; recordId: string } | { taskId: string; retryOf?: string },
): MaintenanceDetailView | null {
  const detail = response?.data;
  if (response?.success !== true || !detail || !matchesMaintenanceRun(detail, expected.taskId) ||
      !Array.isArray(detail.results)) return null;
  if ('recordId' in expected) return detail.id === expected.recordId ? detail : null;
  return (detail.retryOf ?? undefined) === expected.retryOf && detail.id !== expected.retryOf ? detail : null;
}
