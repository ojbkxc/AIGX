import type {
  AccountConfigField,
  AccountConfigPatch,
  AccountLimiterRule,
  AccountProxyConfig,
  AccountUsageQueryConfig,
} from '../configTypes';
import { ACCOUNT_CONCURRENCY_MAX } from '../configTypes';
import type { Account } from '../types';

export type SettingsTabId =
  | 'basic'
  | 'proxy'
  | 'rpm'
  | 'limiter'
  | 'query'
  | 'credential'
  | 'provider'
  | 'usage'
  | 'export';

export type IntervalUnit = 'seconds' | 'minutes' | 'hours';

export const UNIT_SECONDS: Record<IntervalUnit, number> = { seconds: 1, minutes: 60, hours: 3600 };

export const USAGE_MIN_SECONDS = 30;
export const USAGE_MAX_SECONDS = 86_400;
export const USAGE_MIN_TIMEOUT = 15;
export const USAGE_MAX_TIMEOUT = 180;
export const USAGE_DEFAULT_TIMEOUT = 60;
export const USAGE_MAX_RETRIES = 10;

export type SettingsDraft = {
  label: string;
  group: string;
  enabled: boolean;
  /** 后端账号字段尚未提供 allowRouteSkip；草稿照常维护，保存时若服务端未回显会如实报错。 */
  allowRouteSkip: boolean;
  concurrency: string;
  userAgent: string;
  priority: string;
  proxy: AccountProxyConfig | undefined;
  maxRpm: string;
  rpmWaitSeconds: string;
  limiters: AccountLimiterRule[];
  usageEnabled: boolean;
  scheduleMode?: AccountUsageQueryConfig['schedule_mode'];
  intervalInput: string;
  unit: IntervalUnit;
  timeoutInput: string;
  retriesInput: string;
  credentialMode: string;
  /** 自定义查询凭证新值：空串表示不修改；清除走单独确认的即时操作。 */
  credentialDraft: string;
  lowBalanceInput: string;
};

export type Translate = (key: string, options?: Record<string, unknown>) => string;

type UsageQueryView = AccountUsageQueryConfig & { credential_configured?: boolean };

export function usageQueryView(account: Account): UsageQueryView {
  return (account.usageQuery ?? {}) as UsageQueryView;
}

export function usageCredentialConfigured(account: Account): boolean {
  const view = usageQueryView(account);
  return view.credential_configured === true || Boolean(view.credential_value);
}

/** 把秒数拆成「数字 + 最大可整除单位」；0（关闭）默认落 5 分钟方便重新开启。 */
export function splitInterval(seconds: number): { value: string; unit: IntervalUnit } {
  if (seconds > 0 && seconds % 3600 === 0) return { value: String(seconds / 3600), unit: 'hours' };
  if (seconds > 0 && seconds % 60 === 0) return { value: String(seconds / 60), unit: 'minutes' };
  if (seconds > 0) return { value: String(seconds), unit: 'seconds' };
  return { value: '5', unit: 'minutes' };
}

function nonNegativeIntText(value: number | null | undefined, fallback = '0'): string {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? String(Math.round(value)) : fallback;
}

/** 只有当账号视图本身携带 allowRouteSkip（后端支持）时才把该开关纳入保存。 */
export function allowRouteSkipSupported(account: Account, explicit?: boolean): boolean {
  return explicit ?? Object.prototype.hasOwnProperty.call(account, 'allowRouteSkip');
}

export function draftFromAccount(account: Account): SettingsDraft {
  const uq = usageQueryView(account);
  const interval = typeof uq.interval_seconds === 'number' && Number.isFinite(uq.interval_seconds) ? uq.interval_seconds : 0;
  const usageEnabled = interval > 0;
  const split = splitInterval(usageEnabled ? interval : 0);
  const allowRouteSkip = (account as Account & { allowRouteSkip?: boolean }).allowRouteSkip !== false;
  return {
    label: account.label ?? '',
    group: account.group ?? '',
    enabled: account.status === 'active',
    allowRouteSkip,
    concurrency: nonNegativeIntText(account.maxConcurrent),
    userAgent: account.userAgent ?? '',
    priority: typeof account.priority === 'number' && Number.isFinite(account.priority) ? String(account.priority) : '',
    proxy: account.proxy ? { ...account.proxy } : undefined,
    maxRpm: nonNegativeIntText(account.maxRpm),
    rpmWaitSeconds: nonNegativeIntText(account.rpmWaitSeconds),
    limiters: (account.limiters ?? []).map(rule => ({ ...rule })),
    usageEnabled,
    scheduleMode: uq.schedule_mode === 'fixed' || uq.schedule_mode === 'global' ? uq.schedule_mode : undefined,
    intervalInput: split.value,
    unit: split.unit,
    timeoutInput: String(typeof uq.timeout_seconds === 'number' ? uq.timeout_seconds : USAGE_DEFAULT_TIMEOUT),
    retriesInput: String(typeof uq.retry_count === 'number' ? uq.retry_count : 3),
    credentialMode: uq.credential_mode === 'custom' ? 'custom' : 'default',
    credentialDraft: '',
    lowBalanceInput: typeof uq.low_balance_threshold === 'number' && Number.isFinite(uq.low_balance_threshold)
      ? String(uq.low_balance_threshold)
      : '',
  };
}

function cleanProxy(value: AccountProxyConfig | undefined): AccountProxyConfig {
  const mode = value?.mode ?? 'direct';
  const next: AccountProxyConfig = { mode };
  if (value?.url) next.url = value.url;
  if (value?.pool_id) next.pool_id = value.pool_id;
  if (value?.subscription_url) next.subscription_url = value.subscription_url;
  if (value?.use_system !== undefined) next.use_system = value.use_system;
  return next;
}

function cleanLimiters(rules: AccountLimiterRule[]): AccountLimiterRule[] {
  return rules.map(rule => ({
    id: rule.id,
    enabled: rule.enabled,
    kind: rule.kind,
    threshold: rule.threshold,
    window_seconds: rule.window_seconds,
    ...(rule.condition ? { condition: rule.condition } : {}),
  }));
}

export function intervalSecondsOf(draft: SettingsDraft): number {
  if (!draft.usageEnabled) return 0;
  const input = Number(draft.intervalInput);
  if (!draft.intervalInput.trim() || !Number.isFinite(input) || input <= 0) return NaN;
  return Math.round(input * UNIT_SECONDS[draft.unit]);
}

function lowBalanceOf(draft: SettingsDraft): number | null | undefined {
  const raw = draft.lowBalanceInput.trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** 构造完整的 usageQuery 对象（整体替换语义，见后端 `account.usage_query = value`）。 */
export function buildUsageQuery(draft: SettingsDraft): AccountUsageQueryConfig {
  const seconds = intervalSecondsOf(draft);
  const timeout = Number(draft.timeoutInput);
  const retries = Number(draft.retriesInput);
  const threshold = lowBalanceOf(draft);
  const next: AccountUsageQueryConfig = {
    ...(draft.scheduleMode && { schedule_mode: draft.scheduleMode }),
    interval_seconds: Number.isFinite(seconds) && seconds > 0 ? seconds : 0,
    timeout_seconds: Number.isInteger(timeout) && timeout >= USAGE_MIN_TIMEOUT && timeout <= USAGE_MAX_TIMEOUT ? timeout : USAGE_DEFAULT_TIMEOUT,
    retry_count: Number.isInteger(retries) && retries >= 0 && retries <= USAGE_MAX_RETRIES ? retries : 0,
    credential_mode: draft.credentialMode === 'custom' ? 'custom' : 'default',
    low_balance_threshold: threshold ?? null,
  };
  // Omission preserves the stored credential. Submit only a value typed in this edit.
  if (draft.credentialMode === 'custom' && draft.credentialDraft.trim()) next.credential_value = draft.credentialDraft.trim();
  return next;
}

export type FieldErrors = Partial<Record<AccountConfigField | 'enabled' | 'allowRouteSkip', string>>;

/** 校验并生成脏字段 patch；有校验错误时返回 errors 与出错页签。 */
export function buildConfigChanges(
  account: Account,
  draft: SettingsDraft,
  concurrencyDefault = 0,
  supportsRouteSkip?: boolean,
): { patch: Omit<AccountConfigPatch, 'expected_revision'> & { allowRouteSkip?: boolean }; dirtyFields: Array<AccountConfigField | 'enabled'>; errors: FieldErrors; tab: SettingsTabId | null } {
  const base = draftFromAccount(account);
  const patch: Omit<AccountConfigPatch, 'expected_revision'> & { allowRouteSkip?: boolean } = {};
  const dirtyFields: Array<AccountConfigField | 'enabled'> = [];
  const errors: FieldErrors = {};
  let errorTab: SettingsTabId | null = null;
  const fail = (field: keyof FieldErrors, message: string, tab: SettingsTabId) => {
    errors[field] = message;
    if (!errorTab) errorTab = tab;
  };

  const label = draft.label.trim();
  const group = draft.group.trim();
  if (label.length > 64) fail('label', '备注名不能超过 64 个字符', 'basic');
  else if (label !== (account.label ?? '')) { patch.label = label || null; dirtyFields.push('label'); }
  if (group.length > 64) fail('group', '自定义分组不能超过 64 个字符', 'basic');
  else if (group !== (account.group ?? '')) { patch.group = group || null; dirtyFields.push('group'); }
  if (draft.enabled !== (account.status === 'active')) dirtyFields.push('enabled');

  const routeSkipSupported = allowRouteSkipSupported(account, supportsRouteSkip);
  if (routeSkipSupported && draft.allowRouteSkip !== base.allowRouteSkip) {
    patch.allowRouteSkip = draft.allowRouteSkip;
  }

  const conc = Number(draft.concurrency);
  if (!draft.concurrency.trim() || !Number.isInteger(conc) || conc < 0 || conc > ACCOUNT_CONCURRENCY_MAX) {
    fail('maxConcurrent', '并发上限必须是 0–999 的整数', 'basic');
  } else if (conc !== (account.maxConcurrent ?? 0)) {
    patch.maxConcurrent = conc;
    dirtyFields.push('maxConcurrent');
  }
  void concurrencyDefault;

  const ua = draft.userAgent.trim();
  const hasControl = Array.from(ua).some(ch => { const code = ch.charCodeAt(0); return code < 32 || code === 127; });
  if (ua.length > 512 || hasControl) {
    fail('userAgent', 'User-Agent 不能超过 512 个字符或包含控制字符', 'basic');
  } else if (ua !== (account.userAgent ?? '').trim()) {
    patch.userAgent = ua || null;
    dirtyFields.push('userAgent');
  }

  const priorityRaw = draft.priority.trim();
  if (priorityRaw !== (account.priority === null || account.priority === undefined ? '' : String(account.priority))) {
    const priority = Number(priorityRaw);
    if (!priorityRaw || !Number.isInteger(priority)) {
      fail('priority', '优先级必须是整数（数值越大越优先）', 'basic');
    } else {
      patch.priority = priority;
      dirtyFields.push('priority');
    }
  }

  if (JSON.stringify(cleanProxy(draft.proxy)) !== JSON.stringify(cleanProxy(account.proxy ?? undefined))) {
    const nextProxy = cleanProxy(draft.proxy);
    if (nextProxy.mode === 'custom' && nextProxy.url) {
      try {
        const parsed = new URL(nextProxy.url.trim());
        if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) throw new Error('protocol');
      } catch {
        fail('proxy', '代理 URL 格式不正确（支持 http/https/socks5/socks5h，端口须为 1-65535）', 'proxy');
      }
    }
    patch.proxy = nextProxy;
    dirtyFields.push('proxy');
  }

  const maxRpm = Number(draft.maxRpm);
  if (!draft.maxRpm.trim() || !Number.isInteger(maxRpm) || maxRpm < 0 || maxRpm > 100000) {
    fail('maxRpm', '每分钟请求上限必须是 0~100000 的整数', 'rpm');
  } else if (maxRpm !== (account.maxRpm ?? 0)) {
    patch.maxRpm = maxRpm;
    dirtyFields.push('maxRpm');
  }

  const rpmWait = Number(draft.rpmWaitSeconds);
  if (!draft.rpmWaitSeconds.trim() || !Number.isInteger(rpmWait) || rpmWait < 0 || rpmWait > 300) {
    fail('rpmWaitSeconds', 'RPM 等待秒数必须是 0~300 的整数', 'rpm');
  } else if (rpmWait !== (account.rpmWaitSeconds ?? 0)) {
    patch.rpmWaitSeconds = rpmWait;
    dirtyFields.push('rpmWaitSeconds');
  }

  if (JSON.stringify(cleanLimiters(draft.limiters)) !== JSON.stringify(cleanLimiters(account.limiters ?? []))) {
    patch.limiters = draft.limiters.map(rule => ({ ...rule }));
    dirtyFields.push('limiters');
  }

  const seconds = intervalSecondsOf(draft);
  if (draft.usageEnabled && (!Number.isFinite(seconds) || seconds < USAGE_MIN_SECONDS || seconds > USAGE_MAX_SECONDS)) {
    fail('usageQuery', '查询间隔必须是 0 秒（关闭）或 30 秒 ~ 24 小时', 'query');
  }
  const timeout = Number(draft.timeoutInput);
  if (!draft.timeoutInput.trim() || !Number.isInteger(timeout) || timeout < USAGE_MIN_TIMEOUT || timeout > USAGE_MAX_TIMEOUT) {
    fail('usageQuery', '整轮查询时限必须是 15~180 秒的整数', 'query');
  }
  const retries = Number(draft.retriesInput);
  if (!draft.retriesInput.trim() || !Number.isInteger(retries) || retries < 0 || retries > USAGE_MAX_RETRIES) {
    fail('usageQuery', '失败重试次数必须是 0~10 的整数', 'query');
  }
  if (lowBalanceOf(draft) === undefined) {
    fail('usageQuery', '低余额告警阈值必须是大于等于 0 的数字，或留空', 'query');
  }

  const uqBase = usageQueryView(account);
  const uqChanged =
    (draft.usageEnabled ? Math.round(seconds) : 0) !== (uqBase.interval_seconds ?? 0)
    || (draft.scheduleMode !== undefined && draft.scheduleMode !== uqBase.schedule_mode)
    || timeout !== (uqBase.timeout_seconds ?? USAGE_DEFAULT_TIMEOUT)
    || retries !== (uqBase.retry_count ?? 3)
    || (draft.credentialMode === 'custom' ? 'custom' : 'default') !== (uqBase.credential_mode ?? 'default')
    || lowBalanceOf(draft) !== (uqBase.low_balance_threshold ?? null)
    || (draft.credentialMode === 'custom' && Boolean(draft.credentialDraft.trim()));
  if (uqChanged && !errors.usageQuery) {
    patch.usageQuery = buildUsageQuery(draft);
    dirtyFields.push('usageQuery');
  }

  return { patch, dirtyFields, errors, tab: errorTab };
}

/** 判断每个页签是否有未保存修改（用于页签脏点与底部提示）。 */
export function dirtyTabsOf(
  account: Account,
  draft: SettingsDraft,
  allowedRouteSkipSupported?: boolean,
): Partial<Record<SettingsTabId, boolean>> {
  const base = draftFromAccount(account);
  const { dirtyFields, errors } = buildConfigChanges(account, draft, 0, allowedRouteSkipSupported);
  // Invalid edits are still unsaved input: keep validation and discard confirmation reachable.
  const has = (field: keyof FieldErrors) =>
    dirtyFields.includes(field as AccountConfigField) || Boolean(errors[field]);
  const metaDirty = has('label') || has('group') || has('enabled');
  return {
    basic: metaDirty || has('maxConcurrent') || has('userAgent') || has('priority') || draft.allowRouteSkip !== base.allowRouteSkip,
    proxy: has('proxy'),
    rpm: has('maxRpm') || has('rpmWaitSeconds'),
    limiter: has('limiters'),
    query: has('usageQuery'),
    credential: false,
    provider: false,
    usage: false,
    export: false,
  };
}

export const FIELD_LABELS: Record<string, string> = {
  label: '备注名',
  group: '分组',
  enabled: '启用状态',
  maxConcurrent: '并发上限',
  userAgent: 'User-Agent',
  priority: '优先级',
  proxy: '代理',
  maxRpm: '每分钟请求上限',
  rpmWaitSeconds: 'RPM 等待秒数',
  limiters: '限制器规则',
  usageQuery: '查询设置',
  allowRouteSkip: '失败后允许换号',
};

export const FIELD_TAB: Record<string, SettingsTabId> = {
  label: 'basic',
  group: 'basic',
  enabled: 'basic',
  maxConcurrent: 'basic',
  userAgent: 'basic',
  priority: 'basic',
  allowRouteSkip: 'basic',
  proxy: 'proxy',
  maxRpm: 'rpm',
  rpmWaitSeconds: 'rpm',
  limiters: 'limiter',
  usageQuery: 'query',
};

/** A successful config PATCH advances the revision of this exact account. */
export function isNewerSettingsReceipt(value: unknown, current: Account): value is Account {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<Account>;
  return row.id === current.id && row.tenant_id === current.tenant_id && row.provider === current.provider
    && row.generation === current.generation && typeof row.revision === 'number'
    && Number.isSafeInteger(row.revision) && row.revision > current.revision
    && Boolean(row.source_lock && row.credential && row.dispatch && row.status);
}

/**
 * 核对服务端返回的最新账号是否真的持久化了提交的字段。
 * 只把「服务端确认持久化」当作成功——后端不支持该字段（忽略或丢弃）时不谎报。
 */
export function verifySavedFields(
  saved: unknown,
  patch: Omit<AccountConfigPatch, 'expected_revision'> & { allowRouteSkip?: boolean },
): { ok: true } | { ok: false; missing: string[] } {
  const fields = Object.keys(patch).filter(key => patch[key as keyof typeof patch] !== undefined);
  if (!saved || typeof saved !== 'object') return fields.length ? { ok: false, missing: fields } : { ok: true };
  const row = saved as Record<string, unknown>;
  const missing: string[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (key === 'label' || key === 'group') {
      const expected = value === null ? '' : String(value).trim();
      if ((row[key] == null ? '' : String(row[key]).trim()) !== expected) missing.push(key);
      continue;
    }
    if (key === 'userAgent') {
      if (String(row.userAgent ?? '').trim() !== String(value ?? '').trim()) missing.push(key);
      continue;
    }
    if (key === 'proxy') {
      if (JSON.stringify(cleanProxy((row.proxy as AccountProxyConfig | undefined) ?? undefined)) !== JSON.stringify(cleanProxy(value as AccountProxyConfig))) missing.push(key);
      continue;
    }
    if (key === 'limiters') {
      if (JSON.stringify(cleanLimiters((row.limiters as AccountLimiterRule[] | undefined) ?? [])) !== JSON.stringify(cleanLimiters(value as AccountLimiterRule[]))) missing.push(key);
      continue;
    }
    if (key === 'usageQuery') {
      const sent = value as AccountUsageQueryConfig;
      const got = (row.usageQuery ?? null) as UsageQueryView | null;
      if (!got || typeof got !== 'object') { missing.push(key); continue; }
      const compareKeys: Array<keyof AccountUsageQueryConfig> = ['interval_seconds', 'timeout_seconds', 'retry_count', 'low_balance_threshold'];
      if (sent.schedule_mode !== undefined) compareKeys.push('schedule_mode');
      const mismatch = compareKeys.some(field => {
        const want = sent[field] ?? null;
        const actual = got[field] ?? null;
        return want !== actual;
      }) || (sent.credential_mode || 'default') !== (got.credential_mode || 'default');
      if (mismatch) { missing.push(key); continue; }
      const configured = got.credential_configured === true || Boolean(got.credential_value);
      // '' = 显式清除；null 在后端语义是保留（Rust Option::None），只在预期保留时不强制为 false
      if (sent.credential_value === '' && configured) missing.push(key);
      else if (typeof sent.credential_value === 'string' && sent.credential_value && !configured) missing.push(key);
      continue;
    }
    if (key === 'allowRouteSkip') {
      if (row.allowRouteSkip !== value) missing.push(key);
      continue;
    }
    if (row[key] !== value) missing.push(key);
  }
  return missing.length ? { ok: false, missing } : { ok: true };
}

export function concurrencyDefaultOf(account: Account, explicit?: number): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit)) return explicit;
  const record = account as Account & { concurrencyDefault?: number; capabilities?: { concurrencyDefault?: number } };
  const value = record.concurrencyDefault ?? record.capabilities?.concurrencyDefault;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}
