import { authHeaders, handleUnauthorized } from './auth-session';

/**
 * 签到中心「定时签到」总控（对齐 A2A auto.enabled 总开关）。
 *
 * 只管**定时执行**：关闭后后台按计划派发的签到停摆，但手动单签、批量预检执行、
 * 平台级计划单独启停仍可用。默认开启（后端缺省值，兼容旧版）。
 */
const BASE = '/api/plugins/checkins/settings';

export type MakeupRule = {
  enabled: boolean;
  time: string;
  gap_minutes: number;
  revision: number;
  updated_utc_ms: number;
};

export type CheckinSettings = {
  auto_enabled: boolean;
  updated_utc_ms: number;
  makeup?: MakeupRule;
  makeup_platforms?: Record<string, { rule: MakeupRule | null; updated_utc_ms: number }>;
};

export type MakeupEdit = {
  plugin?: string;
  inherit: boolean;
  enabled: boolean;
  time: string;
  gap_minutes: number;
  expected_revision: number;
  confirm: boolean;
};

const validPlatform = (key: string) => /^[a-zA-Z0-9_.-]{1,128}$/.test(key);
export function validMakeupTime(value: string): boolean {
  return /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(value);
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function readRule(value: unknown): MakeupRule | null {
  const row = obj(value);
  if (!row || typeof row.enabled !== 'boolean' || typeof row.time !== 'string' || !validMakeupTime(row.time)
      || !integer(row.gap_minutes) || row.gap_minutes > 120 || !integer(row.updated_utc_ms)
      || !integer(row.revision) || (row.enabled && (!row.revision || !row.updated_utc_ms))) return null;
  return { enabled: row.enabled, time: row.time, gap_minutes: row.gap_minutes,
    revision: row.revision, updated_utc_ms: row.updated_utc_ms };
}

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
  const base = { auto_enabled: row.auto_enabled, updated_utc_ms: row.updated_utc_ms };
  if (row.makeup === undefined && row.makeup_platforms === undefined) return base;
  const makeup = readRule(row.makeup);
  if (!makeup) return null;
  if (row.makeup_platforms === undefined) return { ...base, makeup };
  const platforms = obj(row.makeup_platforms);
  if (!platforms) return null;
  const rules: NonNullable<CheckinSettings['makeup_platforms']> = Object.create(null);
  for (const [key, value] of Object.entries(platforms)) {
    const entry = obj(value);
    if (!validPlatform(key) || !entry || !integer(entry.updated_utc_ms) || !entry.updated_utc_ms) return null;
    const rule = readRule(entry.rule);
    if (entry.rule !== null && (!rule || rule.updated_utc_ms !== entry.updated_utc_ms ||
        !rule.revision || rule.revision > makeup.revision)) return null;
    rules[key] = { rule, updated_utc_ms: entry.updated_utc_ms };
  }
  return { ...base, makeup, makeup_platforms: rules };
}

async function call(signal: AbortSignal, body?: { auto_enabled: boolean } | { makeup: Omit<MakeupEdit, 'plugin' | 'inherit'>; plugin_id?: string; inherit?: boolean }): Promise<CheckinSettings> {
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
  if (body && 'makeup' in body && (data?.mode !== 'admin_upstream_checkin_settings'
      || data.customer_checkin_separate !== true)) throw invalid();
  return settings;
}

export function fetchCheckinSettings(signal: AbortSignal): Promise<CheckinSettings> {
  return call(signal);
}

export function updateCheckinSettings(signal: AbortSignal, autoEnabled: boolean): Promise<CheckinSettings> {
  return call(signal, { auto_enabled: autoEnabled });
}

export async function updateCheckinMakeup(signal: AbortSignal, edit: MakeupEdit): Promise<CheckinSettings> {
  const { plugin, inherit, ...makeup } = edit;
  if ((plugin !== undefined && !validPlatform(plugin)) || (inherit && !plugin)
      || ((inherit || makeup.enabled) && !makeup.confirm) || !integer(makeup.expected_revision)
      || !validMakeupTime(makeup.time) || !integer(makeup.gap_minutes) || makeup.gap_minutes > 120) throw invalid();
  const saved = await call(signal, plugin ? { plugin_id: plugin, inherit, makeup } : { makeup });
  const version = makeup.expected_revision + 1;
  if (saved.makeup?.revision !== version) throw invalid();
  const rule = plugin ? saved.makeup_platforms?.[plugin]?.rule : saved.makeup;
  if (inherit ? rule !== null : !rule || rule.revision !== version || rule.enabled !== makeup.enabled
    || rule.time !== makeup.time || rule.gap_minutes !== makeup.gap_minutes) throw invalid();
  return saved;
}

/** Master timestamps and makeup revisions advance independently. A read from
 * an older backend must never leave unsupported write controls on screen. */
export function mergeCheckinSettings(current: CheckinSettings, next: CheckinSettings): CheckinSettings {
  const master = current.updated_utc_ms > next.updated_utc_ms ? current : next;
  const rules = current.makeup && next.makeup && current.makeup.revision > next.makeup.revision
    && Boolean(current.makeup_platforms) === Boolean(next.makeup_platforms) ? current : next;
  if (master === rules) return master;
  return { ...rules, auto_enabled: master.auto_enabled, updated_utc_ms: master.updated_utc_ms };
}
