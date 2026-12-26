export const periods = new Map([
  ['5h','5 小时'], ['daily','每日'], ['weekly','每周'], ['monthly','每月'],
  ['mcp_daily','每日'], ['mcp_weekly','每周'], ['mcp_monthly','每月'],
]);
const units = new Set(['USD','CNY','EUR','credits','points','tokens','requests','积分','%']);
const numeric = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
export type QuotaWindow = { window: string; groupIndex?: number; remaining?: number; used?: number; limit?: number;
  remainingPercent?: number; resetsAt?: number; unit?: string; unlimited?: true;
  windowSeconds?: number; countdownActive?: boolean };

/** Only numeric quota measurements and fixed vocabulary, never arbitrary plugin captions. */
export function readQuotaWindows(value: unknown): QuotaWindow[] {
  if (!Array.isArray(value)) return [];
  const result: QuotaWindow[] = [];
  for (const row of value.slice(0,64)) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || !periods.has(row.window)) continue;
    const item: QuotaWindow = {window:row.window};
    for (const k of ['remaining','used','limit'] as const) if (numeric(row[k])) item[k]=row[k];
    if (numeric(row.remainingPercent) && row.remainingPercent >= 0 && row.remainingPercent <= 100) item.remainingPercent=row.remainingPercent;
    if (row.unlimited === true) item.unlimited=true;
    const windowSeconds = numeric(row.windowSeconds) ? row.windowSeconds : row.window_seconds;
    if (numeric(windowSeconds) && windowSeconds > 0) item.windowSeconds=windowSeconds;
    if (row.countdownActive === true) item.countdownActive=true;
    if (Object.keys(item).length === 1) continue;
    if (Number.isSafeInteger(row.resetsAt) && row.resetsAt>=1e12 && row.resetsAt<=8640000000000000) item.resetsAt=row.resetsAt;
    if (Number.isInteger(row.groupIndex) && row.groupIndex>=1 && row.groupIndex<=64) item.groupIndex=row.groupIndex;
    if (units.has(row.unit)) item.unit=row.unit;
    result.push(item);
  }
  return result;
}
