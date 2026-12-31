import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Input, SkeletonList, Switch } from './ui';
import { authHeaders, handleUnauthorized } from '../api/auth-session';
import { displayName } from '../pages/accounts/mappers';
import { readRegistryCheckins } from '../api/checkinRegistry';
import { readSettings, type CheckinSettings } from '../api/checkinSettings';
import CheckinActionStatus from './CheckinActionStatus';
import CheckinCalendarWindow from './CheckinCalendarWindow';
import { checkinAccountStatusHint, checkinAccountStatusLabel, deriveDailyCheckinStatus } from '../lib/checkinAccountStatus';
import './PluginAccountCheckin.css';

const BASE = '/api/plugins/checkins';
const CAPABILITY_STATES = ['supported', 'unsupported', 'unknown'] as const;
const TRIGGERS = ['manual', 'scheduled'] as const;
const STATUSES = ['claimed', 'started', 'indeterminate', 'confirmed', 'rejected', 'captcha'] as const;
const VERIFICATIONS = ['checked_in', 'not_checked_in', 'unknown'] as const;

type Capability = {
  state: typeof CAPABILITY_STATES[number];
  reason: string;
  method: string | null;
  declared?: { checkin: boolean; claims: boolean; tasks?: boolean } | null;
  claims?: boolean;
  tasks?: boolean;
  status_query?: boolean;
};
type Verification = { outcome: typeof VERIFICATIONS[number]; at_utc_ms: number };
type Occurrence = {
  occurrence_day: string;
  due_utc_ms: number;
  trigger: typeof TRIGGERS[number];
  status: typeof STATUSES[number];
  claimed_utc_ms: number;
  started_utc_ms: number | null;
  finished_utc_ms: number | null;
  verification: Verification | null;
};
type Plan = {
  cron: string;
  timezone: string;
  auto_enabled: boolean;
  revision: number;
  exists: boolean;
  updated_utc_ms: number | null;
};
type AccountView = {
  /** Current admin-directory identity, never sourced from enrollment/history JSON. */
  current_display_name?: string;
  account_id: string;
  plugin_id: string;
  plugin_version: string;
  package_digest: string;
  account_revision: number;
  account_active: boolean;
  /** Administrator participation preference; absent on older backends (treat as true). */
  checkin_enabled?: boolean;
  capability: Capability;
  plan: Plan;
  calendar_window?: unknown;
  latest: Occurrence | null;
  today_day?: string;
  done_today?: boolean;
  account_label?: string | null;
  today?: { day: string; occurrence: Occurrence | null } | null;
  history_count: number;
};
type HistoryEvent = {
  seq: number;
  at_utc_ms: number;
  trigger: typeof TRIGGERS[number] | null;
  occurrence_day: string | null;
  outcome: string;
  detail: string | null;
  actor: string | null;
};
type RunResult = {
  account_id: string;
  outcome: string;
  checked_in: boolean;
  reason: string | null;
  capability: Capability;
  plan: Plan;
  occurrence: Occurrence | null;
};
type VerifyResult = {
  account_id: string;
  outcome: string;
  verification: typeof VERIFICATIONS[number] | null;
  checked_in: boolean;
  reason: string | null;
  capability: Capability;
  plan: Plan;
  occurrence: Occurrence | null;
};
type Detail = { account: AccountView; history: HistoryEvent[] };

/** Toggle administrator participation; mirrors PUT /api/plugins/checkins/accounts/:id/participation. */
export async function updateCheckinParticipation(
  signal: AbortSignal,
  accountId: string,
  expectedAccountRevision: number,
  enabled: boolean,
): Promise<AccountView> {
  const data = await request(signal, `${BASE}/accounts/${encodeURIComponent(accountId)}/participation`, {
    expected_account_revision: expectedAccountRevision,
    enabled,
  }, 'PUT');
  const next = readAccount(data.account);
  if (next.account_id !== accountId) throw new Error('Unexpected check-in account');
  return next;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function optionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function isCapability(value: unknown): value is Capability {
  const row = object(value);
  if (!row || !CAPABILITY_STATES.some(state => state === row.state) || typeof row.reason !== 'string' ||
      (row.method !== null && typeof row.method !== 'string') || row.reason.length > 128 || row.reason.length === 0) return false;
  if (!optionalBoolean(row.claims) || !optionalBoolean(row.tasks) || !optionalBoolean(row.status_query)) return false;
  if (row.declared === undefined || row.declared === null) return true;
  const declared = object(row.declared);
  return !!declared && typeof declared.checkin === 'boolean' && typeof declared.claims === 'boolean' &&
    (declared.tasks === undefined || typeof declared.tasks === 'boolean');
}

function isPlan(value: unknown): value is Plan {
  const row = object(value);
  return !!row && typeof row.cron === 'string' && typeof row.timezone === 'string' &&
    typeof row.auto_enabled === 'boolean' && typeof row.revision === 'number' &&
    Number.isInteger(row.revision) && row.revision >= 0 && typeof row.exists === 'boolean' &&
    (row.updated_utc_ms === null || typeof row.updated_utc_ms === 'number');
}

function isOccurrence(value: unknown): value is Occurrence {
  const row = object(value);
  if (!row || typeof row.occurrence_day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.occurrence_day) ||
      typeof row.due_utc_ms !== 'number' || !TRIGGERS.some(trigger => trigger === row.trigger) ||
      !STATUSES.some(status => status === row.status) || typeof row.claimed_utc_ms !== 'number' ||
      (row.started_utc_ms !== null && typeof row.started_utc_ms !== 'number') ||
      (row.finished_utc_ms !== null && typeof row.finished_utc_ms !== 'number')) return false;
  if (row.verification === null) return true;
  const verification = object(row.verification);
  return !!verification && VERIFICATIONS.some(outcome => outcome === verification.outcome) &&
    typeof verification.at_utc_ms === 'number';
}

export function readCheckinSchedule(row: AccountView): {
  state: 'legacy_active' | 'legacy_disabled' | 'window_active' | 'window_disabled' | 'unconfigured' | 'unknown';
  timezone?: string;
  cron?: string;
  windowText?: string;
  windowEnd?: number;
} {
  const legacy = row.plan;
  const configuredLegacy = legacy.exists && !!legacy.cron.trim() && !!legacy.timezone.trim();
  const legacyActive = configuredLegacy && legacy.auto_enabled;
  const legacyDetails = { cron: legacy.cron, timezone: legacy.timezone };
  if (row.calendar_window === null) {
    if (!configuredLegacy) return { state: legacy.exists || legacy.auto_enabled ? 'unknown' : 'unconfigured' };
    return { state: legacyActive ? 'legacy_active' : 'legacy_disabled', ...legacyDetails };
  }
  if (row.calendar_window === undefined) {
    return legacyActive ? { state: 'legacy_active', ...legacyDetails } : { state: 'unknown' };
  }
  const calendar = object(row.calendar_window);
  const window = object(calendar?.window);
  const next = object(calendar?.next);
  const start = window?.start_minute;
  const end = window?.end_minute;
  if (!calendar || calendar.schema !== 1 || typeof calendar.enabled !== 'boolean' ||
      typeof calendar.timezone !== 'string' || !calendar.timezone.trim() ||
      typeof start !== 'number' || !Number.isInteger(start) || start < 0 ||
      typeof end !== 'number' || !Number.isInteger(end) || end < start || end >= 1440 ||
      (calendar.enabled
        ? !next || typeof next.local_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(next.local_date) ||
          typeof next.at_utc_ms !== 'number' || !Number.isSafeInteger(next.at_utc_ms) ||
          !Number.isFinite(new Date(next.at_utc_ms).getTime()) || legacy.auto_enabled
        : calendar.next !== null)) return { state: 'unknown' };
  if (legacyActive) return { state: 'legacy_active', ...legacyDetails };
  const pad2 = (v: number) => String(v).padStart(2, '0');
  const fmtMinute = (m: number) => `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
  const windowText = `${fmtMinute(start)}–${fmtMinute(end)}`;
  return { state: calendar.enabled ? 'window_active' : 'window_disabled', timezone: calendar.timezone, windowText, windowEnd: end };
}

function isAccountView(value: unknown): value is AccountView {
  const row = object(value);
  const today = object(row?.today);
  const validDay = !row || row.today === undefined || row.today === null || (!!today &&
    typeof today.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(today.day) &&
    (today.occurrence === null || (isOccurrence(today.occurrence) && today.occurrence.occurrence_day === today.day)));
  return !!row && validDay && typeof row.account_id === 'string' && typeof row.plugin_id === 'string' &&
    typeof row.plugin_version === 'string' && typeof row.package_digest === 'string' &&
    typeof row.account_revision === 'number' && Number.isInteger(row.account_revision) &&
    row.account_revision > 0 && typeof row.account_active === 'boolean' &&
    optionalBoolean(row.checkin_enabled) &&
    isCapability(row.capability) && isPlan(row.plan) &&
    (row.latest === null || isOccurrence(row.latest)) &&
    optionalBoolean(row.done_today) &&
    (row.today_day === undefined || typeof row.today_day === 'string') &&
    (row.account_label === undefined || row.account_label === null || typeof row.account_label === 'string') &&
    typeof row.history_count === 'number';
}

function isHistoryEvent(value: unknown): value is HistoryEvent {
  const row = object(value);
  return !!row && typeof row.seq === 'number' && typeof row.at_utc_ms === 'number' &&
    (row.trigger === null || TRIGGERS.some(trigger => trigger === row.trigger)) &&
    (row.occurrence_day === null || typeof row.occurrence_day === 'string') &&
    typeof row.outcome === 'string' &&
    (row.detail === null || typeof row.detail === 'string') &&
    (row.actor === null || typeof row.actor === 'string');
}

function readDetail(value: Record<string, unknown>): Detail {
  const account = object(value.account);
  const history = value.history;
  if (!account || !isAccountView(account) || !Array.isArray(history) || history.length > 200 ||
      !history.every(isHistoryEvent)) throw new Error('Invalid plugin check-in detail');
  return { account, history };
}

function readAccount(value: unknown): AccountView {
  const account = object(value);
  if (!account || !isAccountView(account)) throw new Error('Invalid plugin check-in account');
  const clean = { ...account };
  delete clean.current_display_name;
  return clean;
}

function readRun(value: Record<string, unknown>, accountId: string): RunResult {
  const capability = value.capability;
  const plan = value.plan;
  if (value.account_id !== accountId || typeof value.outcome !== 'string' || typeof value.checked_in !== 'boolean' ||
      (value.reason !== null && typeof value.reason !== 'string') ||
      !isCapability(capability) || !isPlan(plan) ||
      (value.occurrence !== null && !isOccurrence(value.occurrence))) {
    throw new Error('Invalid plugin check-in result');
  }
  return value as unknown as RunResult;
}

function readVerify(value: Record<string, unknown>, accountId: string): VerifyResult {
  const verification = value.verification;
  if (value.account_id !== accountId || typeof value.outcome !== 'string' || value.checked_in !== false ||
      (value.reason !== null && typeof value.reason !== 'string') ||
      (verification !== null && !VERIFICATIONS.some(outcome => outcome === verification)) ||
      !isCapability(value.capability) || !isPlan(value.plan) ||
      (value.occurrence !== null && !isOccurrence(value.occurrence))) {
    throw new Error('Invalid plugin check-in verification');
  }
  return value as unknown as VerifyResult;
}

function errorStatus(error: unknown): number | undefined {
  const value = object(error)?.status;
  return typeof value === 'number' ? value : undefined;
}

async function request(signal: AbortSignal, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await fetch(path, {
    method,
    body: body && JSON.stringify(body),
    headers: body ? { ...authHeaders(), 'Content-Type': 'application/json' } : authHeaders(),
    signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (response.status === 401) handleUnauthorized();
  const payload: unknown = await response.json().catch(() => null);
  const envelope = object(payload);
  if (!response.ok) {
    const message = typeof envelope?.error === 'string' ? envelope.error : 'Plugin check-in request failed';
    throw Object.assign(new Error(message), { status: response.status });
  }
  const data = object(envelope?.data);
  if (envelope?.success !== true || !data) throw new Error('Invalid plugin check-in response');
  return data;
}

export { request as requestCheckin };

export function runMessage(result: Pick<RunResult, 'outcome' | 'checked_in' | 'reason'>, t: (key: string) => string): string {
  switch (result.outcome) {
    case 'confirmed':
      return result.checked_in ? t('已确认签到成功。') : t('结果未确认（不会自动补签）。');
    case 'already_claimed':
      return result.checked_in ? t('今日已确认签到（本次未重复发起）。') : t('今日已有记录（本次未重复发起）。');
    case 'rejected':
      return t('上游拒绝本次签到。');
    case 'captcha':
      return t('需人工处理（人机验证），不会自动解或重试。');
    case 'unconfirmed':
      return t('结果待核对（不会自动补签）。');
    case 'unsupported':
      return t('此插件不支持签到。');
    case 'runtime_unavailable':
      return result.reason === 'provider_account_unavailable'
        ? t('供应账号尚未绑定或不可用，未发起签到。')
        : t('运行器未就绪，未发起签到（不视为成功）。');
    case 'ineligible':
      return result.reason === 'provider_account_unavailable'
        ? t('供应账号尚未绑定或不可用，未发起签到。')
        : t('当前状态不允许签到。');
    default:
      return t('无法确认操作结果，请核对状态。');
  }
}

function verifyMessage(result: VerifyResult, t: (key: string) => string): string {
  if (result.outcome === 'runtime_unavailable') {
    return result.reason === 'provider_account_unavailable'
      ? t('供应账号尚未绑定或不可用，未查询状态。')
      : t('运行器未就绪，未查询状态。');
  }
  switch (result.verification) {
    case 'checked_in':
      return t('状态查询：上游显示今日已签到（仅核对记录，未重新派发，不计为新签到成功）。');
    case 'not_checked_in':
      return t('状态查询：上游未显示今日已签到（未自动补签）。');
    default:
      return t('状态查询无明确结果，仍待人工核对（未自动补签）。');
  }
}

/** Keep the list, reconciliation dialog and account detail on the same
 * account-bound server receipt contract and outcome vocabulary. */
export function checkinRunNotice(data: Record<string, unknown>, accountId: string, t: (key: string) => string) {
  return runMessage(readRun(data, accountId), t);
}
export function checkinVerifyNotice(data: Record<string, unknown>, accountId: string, t: (key: string) => string) {
  return verifyMessage(readVerify(data, accountId), t);
}

export function capabilityReasonText(reason: string, t: (key: string) => string): string {
  switch (reason) {
    case 'claims_only_not_checkin':
      return t('插件仅声明积分/奖励领取，不提供每日签到。');
    case 'tasks_only_not_checkin':
      return t('插件仅声明任务能力（tasks.v1），不提供每日签到。');
    case 'provider_declares_no_checkin':
      return t('插件声明不提供签到。');
    case 'not_provider_checkin_contract':
      return t('此插件类型不提供上游签到。');
    case 'upstream_rejected':
      return t('上游版本已拒绝此插件，不支持签到。');
    default:
      return t('尚未确认插件是否支持签到。');
  }
}

function occurrenceStatusText(status: Occurrence['status'], t: (key: string) => string): string {
  switch (status) {
    case 'claimed':
      return t('已占用，尚未发起');
    case 'started':
      return t('已发起，结果待核对');
    case 'indeterminate':
      return t('结果待核对（不会自动补签）');
    case 'confirmed':
      return t('已确认签到成功');
    case 'rejected':
      return t('上游拒绝');
    case 'captcha':
      return t('需人工处理（人机验证）');
    default:
      return t('未知状态');
  }
}

function verificationText(verification: Verification, t: (key: string) => string): string {
  switch (verification.outcome) {
    case 'checked_in':
      return t('状态查询：上游显示今日已签到（仅核对，未重派）');
    case 'not_checked_in':
      return t('状态查询：未显示已签到（未自动补签）');
    default:
      return t('状态查询无明确结果');
  }
}

export function makeupHistoryLabels(t: (key: string) => string): Record<string, string> {
  return {
    makeup_probe: t('补签前核对上游'),
    makeup_unknown: t('上游状态不明，未补签'),
    makeup_already_checked_in: t('上游已签到，未补签'),
    makeup_not_checked_in: t('上游确认未签，等待补签'),
    makeup_cancelled: t('补签条件已变化，未补签'),
  };
}

function historyOutcomeText(outcome: string, t: (key: string) => string): string {
  if (outcome.startsWith('makeup_')) return makeupHistoryLabels(t)[outcome] ?? t('其他记录');
  switch (outcome) {
    case 'claimed':
      return t('已占用当日签到名额');
    case 'dispatched':
      return t('已发起一次签到');
    case 'confirmed':
      return t('已确认签到成功');
    case 'rejected':
      return t('上游拒绝');
    case 'captcha':
      return t('需人工处理（人机验证）');
    case 'unconfirmed':
      return t('结果待核对（不会自动补签）');
    case 'already_claimed':
      return t('当日已有记录（未重复发起）');
    case 'start_denied':
      return t('未允许发起');
    case 'stale_completion':
      return t('完成记录已过期');
    case 'verified':
      return t('已核对上游状态');
    case 'authority_updated':
      return t('账号授权状态已更新');
    case 'capability_recorded':
      return t('已记录能力声明');
    case 'schedule_updated':
      return t('签到计划已更新');
    case 'revoked':
      return t('账号已撤销');
    default:
      return t('其他记录');
  }
}

export async function fetchCheckinIndex(signal: AbortSignal) {
  const data = await request(signal, BASE);
  if (data.mode !== 'admin_upstream_checkin' || !Array.isArray(data.accounts) ||
      typeof data.host_available !== 'boolean' || data.customer_checkin_separate !== true)
    throw new Error('Invalid upstream check-in index');
  // Older backends do not ship settings; absence means the scheduler master
  // switch is on (the historical behaviour).
  const settings: CheckinSettings | null = data.settings === undefined ? { auto_enabled: true, updated_utc_ms: 0 } : readSettings(data.settings);
  if (!settings) throw new Error('Invalid upstream check-in settings');
  const registryAccounts = data.registry_accounts === undefined ? undefined : readRegistryCheckins(data.registry_accounts, data.account_profiles);
  const linked = new Map(registryAccounts?.filter(row => row.binding_state === 'linked')
    .map(row => [row.checkin_account_id, row]));
  const accounts = data.accounts.map(readAccount);
  if (new Set(accounts.map(row => row.account_id)).size !== accounts.length) throw new Error('Ambiguous check-in enrollment');
  for (const enrollment of accounts) {
    const member = linked.get(enrollment.account_id);
    if (member?.plugin_id === enrollment.plugin_id) {
      enrollment.current_display_name = displayName({ ...member, id: member.provider_account_id });
    }
  }
  return { accounts, hostAvailable: data.host_available, settings, ...(registryAccounts ? { registryAccounts } : {}) };
}

/** Toggle the scheduler master switch. Mirrors GET/PUT /api/plugins/checkins/settings. */
export async function updateCheckinSettings(signal: AbortSignal, autoEnabled: boolean): Promise<CheckinSettings> {
  const data = await request(signal, `${BASE}/settings`, { auto_enabled: autoEnabled }, 'PUT');
  const settings = readSettings(data.settings);
  if (!settings) throw new Error('Invalid upstream check-in settings');
  return settings;
}

/** Delete every retained check-in record (history only; plans/occurrences kept). */
export async function clearCheckinRecords(signal: AbortSignal): Promise<number> {
  const data = await request(signal, `${BASE}/records/clear`, { confirm: true }, 'POST');
  if (typeof data.cleared_accounts !== 'number' || !Number.isSafeInteger(data.cleared_accounts) || data.cleared_accounts < 0)
    throw new Error('Invalid check-in records clear response');
  return data.cleared_accounts;
}

export default function PluginAccountCheckin({ accountId, disabled = false, standalone = false, showPlan = false, showHistory = false, hostAvailable = true, onChanged }: {
  accountId: string; disabled?: boolean; standalone?: boolean; showPlan?: boolean; showHistory?: boolean; hostAvailable?: boolean; onChanged?: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [open, setOpen] = useState(standalone);
  const [view, setView] = useState<AccountView | null>(null);
  const [history, setHistory] = useState<HistoryEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [cron, setCron] = useState('0 8 * * *');
  const [timezone, setTimezone] = useState('Asia/Shanghai');
  const [autoEnabled, setAutoEnabled] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const working = useRef(false);
  const path = `${BASE}/accounts/${encodeURIComponent(accountId)}`;

  useEffect(() => () => controller.current?.abort(), []);

  const applyDetail = useCallback((detail: Detail) => {
    setView(detail.account);
    setHistory(detail.history);
    setCron(detail.account.plan.cron);
    setTimezone(detail.account.plan.timezone);
    setAutoEnabled(detail.account.plan.auto_enabled);
  }, []);

  const fetchDetail = useCallback(async (signal: AbortSignal): Promise<Detail> => {
    const detail = readDetail(await request(signal, path));
    if (detail.account.account_id !== accountId) throw new Error('Unexpected check-in account');
    return detail;
  }, [accountId, path]);

  const load = useCallback(async (signal: AbortSignal) => {
    setLoading(true);
    setFailed(false);
    try {
      const detail = await fetchDetail(signal);
      if (!signal.aborted) applyDetail(detail);
    } catch {
      if (!signal.aborted) setFailed(true);
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [applyDetail, fetchDetail]);

  useEffect(() => {
    if (!standalone) return;
    const active = new AbortController();
    controller.current = active;
    void load(active.signal);
    return () => active.abort();
  }, [standalone, load]);

  const toggle = () => {
    if (open) {
      controller.current?.abort();
      controller.current = null;
      working.current = false;
      setBusy(false);
      setOpen(false);
      return;
    }
    setNotice('');
    setOpen(true);
    const active = new AbortController();
    controller.current = active;
    void load(active.signal);
  };

  const perform = async (action: (signal: AbortSignal) => Promise<void>) => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || working.current) return;
    working.current = true;
    setBusy(true);
    setNotice('');
    try {
      await action(signal);
    } catch (error) {
      if (!signal.aborted) {
        setNotice(errorStatus(error) === 409
          ? t('账号或状态已变化，请重新读取后再试。')
          : t('无法确认操作结果，请重新读取状态后再试。'));
        try {
          const detail = await fetchDetail(signal);
          if (!signal.aborted) applyDetail(detail);
        } catch {
          // Keep the outcome notice; the next explicit refresh retries the read.
        }
      }
    } finally {
      working.current = false;
      if (!signal.aborted) setBusy(false);
    }
  };

  const runNow = () => {
    if (!view || !view.account_active || view.capability.state !== 'supported') return;
    const revision = view.account_revision;
    void perform(async signal => {
      const data = await request(signal, `${path}/run`, {
        expected_account_revision: revision,
      });
      if (signal.aborted) return;
      setNotice(checkinRunNotice(data, accountId, t));
      const detail = await fetchDetail(signal);
      if (!signal.aborted) {
        applyDetail(detail);
        onChanged?.();
      }
    });
  };

  const verifyNow = () => {
    if (!view || !view.latest) return;
    const revision = view.account_revision;
    const day = view.latest.occurrence_day;
    void perform(async signal => {
      const data = await request(signal, `${path}/verify`, {
        expected_account_revision: revision,
        occurrence_day: day,
      });
      if (signal.aborted) return;
      setNotice(checkinVerifyNotice(data, accountId, t));
      const detail = await fetchDetail(signal);
      if (!signal.aborted) {
        applyDetail(detail);
        onChanged?.();
      }
    });
  };

  const saveSchedule = () => {
    if (!view || !view.account_active || view.capability.state !== 'supported') return;
    const revision = view.account_revision;
    const planRevision = view.plan.revision;
    void perform(async signal => {
      const data = await request(signal, `${path}/schedule`, {
        expected_account_revision: revision,
        expected_plan_revision: planRevision,
        cron,
        timezone,
        auto_enabled: autoEnabled,
      }, 'PUT');
      const next = readAccount(data.account);
      if (next.account_id !== accountId) throw new Error('Unexpected check-in account');
      if (signal.aborted) return;
      setView(next);
      setCron(next.plan.cron);
      setTimezone(next.plan.timezone);
      setAutoEnabled(next.plan.auto_enabled);
      setNotice(t('签到计划已保存。'));
      const detail = await fetchDetail(signal);
      if (!signal.aborted) {
        applyDetail(detail);
        onChanged?.();
      }
    });
  };

  const supported = view?.capability.state === 'supported';
  const active = view?.account_active === true;
  const derived = view ? deriveDailyCheckinStatus(view) : null;
  const rawVisible = derived !== 'unsupported' && derived !== 'disabled';
  const unconfirmed = view?.latest?.status === 'started' || view?.latest?.status === 'indeterminate';
  const controlsDisabled = disabled || busy || loading;
  const claimsSupported = view
    ? (view.capability.claims ?? view.capability.declared?.claims ?? false)
    : false;
  const tasksSupported = view
    ? (view.capability.tasks ?? view.capability.declared?.tasks ?? false)
    : false;
  const statusQuerySupported = view
    ? (view.capability.status_query ?? (supported || claimsSupported))
    : false;

  return <>
    {!standalone && <Button variant="outline" size="sm" disabled={disabled} aria-expanded={open} onClick={toggle}>
      {open ? t('收起上游签到') : t('上游签到')}
    </Button>}
    {open && <section className="plugin-account-checkin basis-full" aria-label={t('上游签到')}>
      <p>{t('仅管理员管理上游账号的签到，与客户每日领额度签到完全分离。')}</p>
      {loading && !view && <SkeletonList rows={1} />}
      {failed && <p role="alert">{t('无法读取上游签到状态。')}</p>}
      {notice && <p role="status" aria-live="polite">{notice}</p>}
      {view && <>
        {derived && <p role="status" data-checkin-status={derived}>
          <Badge>{checkinAccountStatusLabel(derived, t)}</Badge> <span>{checkinAccountStatusHint(derived, t)}</span>
        </p>}
        <p>
          {view.capability.state === 'supported'
            ? (view.capability.reason === 'manifest_declares_checkin'
              ? t('插件清单声明支持签到（checkin.claim）。')
              : t('插件声明支持签到（checkin.claim）。'))
            : view.capability.state === 'unsupported'
              ? t('不支持签到') + '：' + capabilityReasonText(view.capability.reason, t)
              : t('尚未确认插件是否支持签到。')}
        </p>
        <p>{tasksSupported ? t('任务能力：支持（tasks.v1）。') : t('任务能力：不支持。')}</p>
        <p>{claimsSupported ? t('积分/奖励领取：支持（不等于签到）。') : t('积分/奖励领取：不支持。')}</p>
        <p>{statusQuerySupported ? t('状态查询：支持（只读，不等于签到）。') : t('状态查询：不支持。')}</p>
        {!view.account_active && <p>{t('账号已撤销，不能签到。')}</p>}
        {rawVisible && view.latest && <div>
          <p>
            {view.latest.occurrence_day} · {view.latest.trigger === 'scheduled' ? t('定时计划') : t('手动签到')} · {occurrenceStatusText(view.latest.status, t)}
          </p>
          {view.latest.verification && <p>{verificationText(view.latest.verification, t)}</p>}
        </div>}
        <div className="flex flex-wrap items-center gap-2">
          {view.account_active && supported && <Button size="sm" loading={busy} disabled={controlsDisabled || !hostAvailable} onClick={runNow}>
            {t('手动签到')}
          </Button>}
          {unconfirmed && <Button variant="outline" size="sm" disabled={controlsDisabled || !hostAvailable} onClick={verifyNow}>
            {t('核对上游状态（不补签）')}
          </Button>}
        </div>
        {standalone && <CheckinActionStatus account={view} read={request} />}
        {standalone && <CheckinCalendarWindow accountId={accountId} accountRevision={view.account_revision}
          planRevision={view.plan.revision} timezone={view.plan.timezone} legacyEnabled={view.plan.auto_enabled}
          mayEnable={active && supported} disabled={controlsDisabled} refreshAccount={() => {
            const signal = controller.current?.signal;
            if (signal && !signal.aborted) {
              void load(signal);
              onChanged?.();
            }
          }} />}
        <details open={showPlan || undefined} className="plugin-account-checkin-advanced">
          <summary>{t('高级设置')}</summary>
          <p>{t('自动签到只对已确认支持签到的管理员上游账号开放，且默认关闭。')}</p>
          <div className="flex items-center gap-2">
            <Switch
              checked={autoEnabled}
              onChange={setAutoEnabled}
              disabled={!supported || !active || controlsDisabled}
              ariaLabel={t('自动签到')}
            />
            <span>{t('自动签到')}</span>
          </div>
          <Input
            label={t('签到计划（Cron）')}
            value={cron}
            disabled={!supported || !active || controlsDisabled}
            onChange={event => setCron(event.target.value)}
            spellCheck={false}
          />
          <Input
            label={t('计划时区')}
            value={timezone}
            disabled={!supported || !active || controlsDisabled}
            onChange={event => setTimezone(event.target.value)}
            spellCheck={false}
          />
          <Button
            variant="outline"
            size="sm"
            loading={busy}
            disabled={!supported || !active || controlsDisabled}
            onClick={saveSchedule}
          >
            {t('保存签到计划')}
          </Button>
        </details>
        <details open={showHistory || undefined} className="plugin-account-checkin-history">
          <summary>{t('签到历史')}（{history.length}）</summary>
          {history.length === 0 ? <p>{t('暂无签到历史。')}</p> : (
            <ul className="list-disc ps-5">
              {history.map(event => <li key={event.seq}>
                {new Date(event.at_utc_ms).toLocaleString(undefined, { hour12: false })} · {event.occurrence_day ?? '-'} · {historyOutcomeText(event.outcome, t)}
                {event.detail ? ` · ${event.detail}` : ''}
              </li>)}
            </ul>
          )}
        </details>
      </>}
      {failed && !view && <Button variant="outline" size="sm" disabled={disabled} onClick={() => {
        const activeController = controller.current;
        if (activeController) void load(activeController.signal);
      }}>{t('重新读取签到状态')}</Button>}
    </section>}
  </>;
}
