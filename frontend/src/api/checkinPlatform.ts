import { readRegistryCheckins, type RegistryCheckinAccount } from './checkinRegistry';
import { UUID } from '../pages/accounts/types';
import { authHeaders, handleUnauthorized } from './auth-session';

/** 平台级（按 provider 插件）签到计划：创建/修改/启停/结果明细。 */
const BASE = '/api/plugins/checkins/schedules';

export type PlatformScheduleSummary = {
  accounts_total: number;
  accounts_enabled: number;
  done_today: number;
  failed_today: number;
  manual_today: number;
  pending_today: number;
  unknown_today?: number;
  last_activity_utc_ms: number | null;
};

export type PlatformSchedule = {
  plugin_id: string;
  cron: string;
  timezone: string;
  enabled: boolean;
  revision: number;
  created_utc_ms: number;
  updated_utc_ms: number;
  summary: PlatformScheduleSummary | null;
};

export type PlatformApplyResult = {
  account_id: string;
  plugin_id: string;
  ok: boolean;
  outcome: string;
};

export type PlatformScheduleResultRow = {
  account_id: string;
  plugin_id: string;
  account_active: boolean;
  plan: { cron: string; timezone: string; auto_enabled: boolean; revision: number; exists: boolean };
  latest: null | {
    occurrence_day: string;
    status: string;
    /** Display-only; A2A-shaped occurrences omit trigger → '' (rendered as '—'). */
    trigger: string;
    claimed_utc_ms: number | null;
    finished_utc_ms: number | null;
    verification: { outcome: string; at_utc_ms: number } | null;
  };
  history_count: number;
};

type Obj = Record<string, unknown>;

function obj(value: unknown): Obj | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : undefined;
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function readSummary(value: unknown): PlatformScheduleSummary | null {
  const row = obj(value);
  if (!row || !count(row.accounts_total) || !count(row.accounts_enabled)
      || !count(row.done_today) || !count(row.failed_today)
      || !count(row.manual_today) || !count(row.pending_today)
      || (row.unknown_today !== undefined && !count(row.unknown_today))
      || !(row.last_activity_utc_ms === null || typeof row.last_activity_utc_ms === 'number')) return null;
  return {
    accounts_total: row.accounts_total,
    accounts_enabled: row.accounts_enabled,
    done_today: row.done_today,
    failed_today: row.failed_today,
    manual_today: row.manual_today,
    pending_today: row.pending_today,
    ...(count(row.unknown_today) ? { unknown_today: row.unknown_today } : {}),
    last_activity_utc_ms: row.last_activity_utc_ms,
  };
}

function readSchedule(value: unknown): PlatformSchedule | null {
  const row = obj(value);
  if (!row || typeof row.plugin_id !== 'string' || !row.plugin_id
      || typeof row.cron !== 'string' || typeof row.timezone !== 'string'
      || typeof row.enabled !== 'boolean' || !count(row.revision) || row.revision < 1
      || typeof row.created_utc_ms !== 'number' || typeof row.updated_utc_ms !== 'number') return null;
  const summary = readSummary(row.summary);
  if (row.summary !== null && !summary) return null;
  return {
    plugin_id: row.plugin_id,
    cron: row.cron,
    timezone: row.timezone,
    enabled: row.enabled,
    revision: row.revision,
    created_utc_ms: row.created_utc_ms,
    updated_utc_ms: row.updated_utc_ms,
    summary,
  };
}

function readApplyResults(value: unknown): PlatformApplyResult[] | null {
  if (!Array.isArray(value)) return null;
  const out: PlatformApplyResult[] = [];
  for (const entry of value) {
    const row = obj(entry);
    if (!row || typeof row.account_id !== 'string' || typeof row.plugin_id !== 'string'
        || typeof row.ok !== 'boolean' || typeof row.outcome !== 'string') return null;
    out.push({ account_id: row.account_id, plugin_id: row.plugin_id, ok: row.ok, outcome: row.outcome });
  }
  return out;
}

async function call(signal: AbortSignal, path: string, body?: object, method?: string): Promise<Obj> {
  const response = await fetch(path, {
    method: method ?? (body ? 'POST' : 'GET'),
    body: body && JSON.stringify(body),
    headers: body ? { ...authHeaders(), 'Content-Type': 'application/json' } : authHeaders(),
    signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (response.status === 401) handleUnauthorized();
  const payload: unknown = await response.json().catch(() => null);
  const envelope = obj(payload);
  if (!response.ok || envelope?.success !== true) {
    const message = typeof envelope?.error === 'string' ? envelope.error : 'Plugin check-in platform schedule request failed';
    throw Object.assign(new Error(message), { status: response.status });
  }
  const data = obj(envelope?.data);
  if (!data) throw new Error('Invalid plugin check-in platform schedule response');
  return data;
}

export async function listPlatformSchedules(signal: AbortSignal): Promise<PlatformSchedule[]> {
  const data = await call(signal, BASE);
  if (!Array.isArray(data.schedules)) throw new Error('Invalid plugin check-in platform schedules');
  const rows = data.schedules.map(readSchedule);
  if (rows.some(row => row === null)) throw new Error('Invalid plugin check-in platform schedule');
  return rows as PlatformSchedule[];
}

export async function createPlatformSchedule(
  signal: AbortSignal,
  input: { plugin_id: string; cron: string; timezone: string; enabled: boolean },
): Promise<{ schedule: PlatformSchedule; results: PlatformApplyResult[] }> {
  const data = await call(signal, BASE, input);
  const schedule = readSchedule(data.schedule);
  const results = readApplyResults(data.results);
  if (!schedule || !results) throw new Error('Invalid plugin check-in platform schedule receipt');
  return { schedule, results };
}

export async function updatePlatformSchedule(
  signal: AbortSignal,
  pluginId: string,
  input: { expected_revision: number; cron: string; timezone: string; enabled: boolean },
): Promise<{ schedule: PlatformSchedule; results: PlatformApplyResult[] }> {
  const data = await call(signal, `${BASE}/${encodeURIComponent(pluginId)}`, input, 'PUT');
  const schedule = readSchedule(data.schedule);
  const results = readApplyResults(data.results);
  if (!schedule || !results) throw new Error('Invalid plugin check-in platform schedule receipt');
  return { schedule, results };
}

export async function deletePlatformSchedule(
  signal: AbortSignal,
  pluginId: string,
  expectedRevision: number,
): Promise<{ plugin_id: string; disabled_account_ids: string[] }> {
  const data = await call(signal, `${BASE}/${encodeURIComponent(pluginId)}?expected_revision=${encodeURIComponent(String(expectedRevision))}`, undefined, 'DELETE');
  if (typeof data.plugin_id !== 'string' || !Array.isArray(data.disabled_account_ids)
      || !data.disabled_account_ids.every(id => typeof id === 'string')) {
    throw new Error('Invalid plugin check-in platform schedule delete receipt');
  }
  return { plugin_id: data.plugin_id, disabled_account_ids: data.disabled_account_ids as string[] };
}

export async function getPlatformScheduleResults(
  signal: AbortSignal,
  pluginId: string,
): Promise<PlatformScheduleResultRow[]> {
  const data = await call(signal, `${BASE}/${encodeURIComponent(pluginId)}/results`);
  if (!Array.isArray(data.results)) throw new Error('Invalid plugin check-in platform schedule results');
  return data.results.map(entry => {
    const row = obj(entry);
    if (!row || typeof row.account_id !== 'string' || typeof row.plugin_id !== 'string'
        || typeof row.account_active !== 'boolean' || typeof row.history_count !== 'number') {
      throw new Error('Invalid plugin check-in platform schedule result row');
    }
    const plan = obj(row.plan);
    if (!plan || typeof plan.cron !== 'string' || typeof plan.timezone !== 'string'
        || typeof plan.auto_enabled !== 'boolean' || typeof plan.revision !== 'number'
        || typeof plan.exists !== 'boolean') throw new Error('Invalid plugin check-in platform schedule plan');
    return {
      account_id: row.account_id,
      plugin_id: row.plugin_id,
      account_active: row.account_active,
      plan: {
        cron: plan.cron, timezone: plan.timezone, auto_enabled: plan.auto_enabled,
        revision: plan.revision, exists: plan.exists,
      },
      // `latest` is a display-only occurrence. AIGX's A2A-shaped occurrence
      // omits `trigger`/`due_utc_ms`, so read every field leniently (missing →
      // '—') exactly like A2A's RecordRow: a partial row must not blank the
      // whole 结果明细 panel.
      latest: row.latest === null ? null : (() => {
        const latest = obj(row.latest) ?? {};
        const verification = obj(latest.verification);
        return {
          occurrence_day: typeof latest.occurrence_day === 'string' ? latest.occurrence_day : '',
          status: typeof latest.status === 'string' ? latest.status : '',
          trigger: typeof latest.trigger === 'string' ? latest.trigger : '',
          claimed_utc_ms: typeof latest.claimed_utc_ms === 'number' ? latest.claimed_utc_ms : null,
          finished_utc_ms: typeof latest.finished_utc_ms === 'number' ? latest.finished_utc_ms : null,
          verification: verification && typeof verification.outcome === 'string' && typeof verification.at_utc_ms === 'number'
            ? { outcome: verification.outcome, at_utc_ms: verification.at_utc_ms }
            : null,
        };
      })(),
      history_count: row.history_count,
    };
  });
}


export type PlanCoverageRow = {
  account_id: string | null;
  registry_account: RegistryCheckinAccount | null;
  state: 'matches' | 'differs' | 'not_configured' | 'unknown' | 'not_linked' | 'binding_mismatch' | 'calendar_window';
  saved_plan: null | { cron: string; timezone: string; auto_enabled: boolean; revision: number; updated_utc_ms: number | null };
};

/** Compare the result to the selected revision. Older servers don't expose
 * coverage; missing evidence must never be displayed as an empty membership. */
export async function getPlatformPlanCoverage(signal: AbortSignal, selected: PlatformSchedule): Promise<PlanCoverageRow[]> {
  const data = await call(signal, `${BASE}/${encodeURIComponent(selected.plugin_id)}/results`);
  const s = obj(data.schedule);
  const invalid = () => new Error('Unverified platform check-in plan coverage');
  if (data.mode !== 'admin_upstream_checkin_platform_schedule_results' || data.customer_checkin_separate !== true
      || !s || s.plugin_id !== selected.plugin_id || s.revision !== selected.revision || s.cron !== selected.cron
      || s.timezone !== selected.timezone || s.enabled !== selected.enabled || !Array.isArray(data.coverage)) throw invalid();

  const seen = new Set<string>();
  const registry: RegistryCheckinAccount[] = [];
  const rows = data.coverage.map((entry): PlanCoverageRow => {
    const r = obj(entry);
    if (!r) throw invalid();
    const { state, account_id: id } = r;
    if (state !== 'matches' && state !== 'differs' && state !== 'not_configured' && state !== 'unknown'
        && state !== 'not_linked' && state !== 'binding_mismatch' && state !== 'calendar_window') throw invalid();
    if (id !== null) {
      if (typeof id !== 'string' || !UUID.test(id) || seen.has(id)) throw invalid();
      seen.add(id);
    }
    const member = r.registry_account === null ? null : readRegistryCheckins([r.registry_account])[0];
    if (member) {
      if (member.plugin_id !== selected.plugin_id || member.checkin_account_id !== id) throw invalid();
      registry.push(member);
    }
    if ((id === null) !== (state === 'not_linked' || state === 'binding_mismatch')
        || (id === null && (!member || member.binding_state !== (state === 'not_linked' ? 'unlinked' : 'mismatch')))) throw invalid();
    const plan = obj(r.saved_plan);
    if (r.saved_plan === null) {
      if (state === 'matches' || state === 'differs') throw invalid();
      return { state, account_id: id, registry_account: member, saved_plan: null };
    }
    if (!plan || (state !== 'matches' && state !== 'differs' && state !== 'calendar_window')
        || typeof plan.cron !== 'string' || typeof plan.timezone !== 'string' || typeof plan.auto_enabled !== 'boolean'
        || !count(plan.revision) || !(plan.updated_utc_ms === null || count(plan.updated_utc_ms))) throw invalid();
    const same = plan.cron === s.cron && plan.timezone === s.timezone && plan.auto_enabled === s.enabled;
    if ((state === 'matches' && !same) || (state === 'differs' && same)) throw invalid();
    return { state, account_id: id, registry_account: member, saved_plan: {
      cron: plan.cron, timezone: plan.timezone, auto_enabled: plan.auto_enabled, revision: plan.revision,
      updated_utc_ms: plan.updated_utc_ms,
    } };
  });
  readRegistryCheckins(registry); // reject ambiguous registry IDs across the entire preview
  return rows;
}
