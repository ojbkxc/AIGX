/**
 * 用量窗口倒计时激活判定（对齐 A2A v3.7.5 `accounts-usage-windows-data.ts` 的
 * `hasActiveWindowCountdown`）。
 *
 * 满额（remainingPercent >= 100%）窗口常带着一个「完整周期长度」的滑动重置占位时刻
 * （例如 Codex 预热后消耗不足 1%，上游仍报 remainingPercent=100、resetsAt=采集时刻+7 天），
 * 那不是真实的倒计时。判定规则：
 * - unlimited 或无重置时刻 → false；
 * - 非满额（< 100%）且有重置时刻 → true；
 * - 满额：后端显式标记 `countdownActive` → true；或重置时刻距采集参考时刻
 *   `referenceNow` 明显短于完整周期（差值大于 2 分钟容差）→ true，否则 false。
 */
export const SLIDING_RESET_TOLERANCE_MS = 120_000;

export type WindowCountdownInput = {
  unlimited?: boolean;
  resetsAtMs?: number | null;
  remainingPercent?: number | null;
  windowSeconds?: number | null;
  windowCode?: string;
  countdownActive?: boolean;
};

export function inferredWindowDurationMs(input: Pick<WindowCountdownInput, 'windowSeconds' | 'windowCode'>): number | null {
  if (input.windowSeconds !== null && input.windowSeconds !== undefined && input.windowSeconds > 0) {
    return input.windowSeconds * 1000;
  }
  const code = (input.windowCode ?? '').trim().toLowerCase();
  if (code === '5h' || code === '5小时') return 5 * 3_600_000;
  if (code === 'weekly') return 7 * 86_400_000;
  return null;
}

export function hasActiveWindowCountdown(row: WindowCountdownInput, referenceNow: number): boolean {
  if (row.unlimited || row.resetsAtMs === null || row.resetsAtMs === undefined) return false;
  const isFull = row.remainingPercent !== null && row.remainingPercent !== undefined && row.remainingPercent >= 100;
  if (!isFull) return true;
  if (row.countdownActive) return true;
  if (!Number.isFinite(referenceNow) || referenceNow <= 0) return false;
  const durationMs = inferredWindowDurationMs(row);
  if (durationMs === null) return false;
  const remainingMs = row.resetsAtMs - referenceNow;
  return remainingMs > 0 && remainingMs <= durationMs - SLIDING_RESET_TOLERANCE_MS;
}
