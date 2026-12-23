import { authHeaders, handleUnauthorized } from './auth-session';

/**
 * 签到中心「定时签到」总控（对齐 A2A auto.enabled 总开关）。
 *
 * 只管**定时执行**：关闭后后台按计划派发的签到停摆，但手动单签、批量预检执行、
 * 平台级计划单独启停仍可用。默认开启（后端缺省值，兼容旧版）。
 */
const BASE = '/api/plugins/checkins/settings';

export type CheckinSettings = {
  auto_enabled: boolean;
  updated_utc_ms: number;
};

type Obj = Record<string, unknown>;

function obj(value: unknown): Obj | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : undefined;
}

function invalid(): Error {
  return new Error('Invalid plugin check-in settings response');
}

export function readSettings(value: unknown): CheckinSettings | null {
  const row = obj(value);
  if (!row || typeof row.auto_enabled !== 'boolean' || typeof row.updated_utc_ms !== 'number'
      || !Number.isSafeInteger(row.updated_utc_ms) || row.updated_utc_ms < 0) return null;
  return { auto_enabled: row.auto_enabled, updated_utc_ms: row.updated_utc_ms };
}

async function call(signal: AbortSignal, body?: { auto_enabled: boolean }): Promise<CheckinSettings> {
  const response = await fetch(BASE, {
    method: body ? 'PUT' : 'GET',
    body: body && JSON.stringify(body),
    headers: body ? { ...authHeaders(), 'Content-Type': 'application/json' } : authHeaders(),
    signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (response.status === 401) handleUnauthorized();
  const payload: unknown = await response.json().catch(() => null);
  const envelope = obj(payload);
  if (!response.ok) {
    const message = typeof envelope?.error === 'string' ? envelope.error : 'Plugin check-in settings request failed';
    throw Object.assign(new Error(message), { status: response.status });
  }
  const data = obj(envelope?.data);
  const settings = readSettings(data?.settings);
  if (envelope?.success !== true || !settings) throw invalid();
  return settings;
}

export function fetchCheckinSettings(signal: AbortSignal): Promise<CheckinSettings> {
  return call(signal);
}

export function updateCheckinSettings(signal: AbortSignal, autoEnabled: boolean): Promise<CheckinSettings> {
  return call(signal, { auto_enabled: autoEnabled });
}
