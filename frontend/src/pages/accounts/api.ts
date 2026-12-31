import type { MaintenanceRunView } from '../../types';
import { acceptedRun, checkedDetail, readWarmup, savedSchedule, type ManualPlan, type WarmupPlan, type WarmupTarget } from './warmup';
import { parseDailyUsage, type DailyUsage } from './dailyUsage';
/**
 * 插件上游账号 API —— 薄封装 `/api/plugins/provider-accounts*` 与
 * `/api/plugins/accounts/pre-enrollments*`。
 *
 * 与既有 `pages/PluginProviderAccounts.tsx` 调用的是同一组后端接口；这里只把
 * 请求 / 错误归一（带 status 与 blockers）提取出来，供账号页各组件共用。
 */
import { readLocalBodyPhases } from './localBodyPhases';
import { readUsageSnapshot } from './safeUsageReadings';
import type { AccountConfigPatch } from './configTypes';
import { readQuotaWindows } from './readQuotaWindows';
import { authHeaders, handleUnauthorized } from '../../api/auth-session';
import { listPluginInstalls, listPluginSources } from '../../api/pluginCenter';
import { isSourceEvidence, listPluginSourceLocks, sameEvidence, type PluginSourceMatch } from '../../api/pluginPreview';
import { buildPluginRows } from '../plugins/mappers';
import {
  ACCOUNT_PATH, PRE_ENROLLMENTS_PATH, PROVIDER_ID, UUID,
  isAccount, isPreEnrollment, isSession, object,
  type Account, type AccountDisplayProfile, type BatchActionKind, type BatchItemOutcome, type PreEnrollment, type ProviderOption, type Session,
} from './types';

export type ApiFailure = Error & { status?: number; blockers?: string[]; code?: string; detail?: string };

export function failureStatus(error: unknown): number | undefined {
  const value = object(error)?.status;
  return typeof value === 'number' ? value : undefined;
}

export function failureBlockers(error: unknown): string[] {
  const value = object(error)?.blockers;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function failureCode(error: unknown): string | undefined {
  const value = object(error)?.code;
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function failureDetail(error: unknown): string | undefined {
  const value = object(error)?.detail;
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function normalizeLoginLocale(locale?: string): string | undefined {
  const raw = locale?.trim();
  if (!raw) return undefined;
  const lower = raw.toLowerCase().replace(/_/g, '-');
  if (lower === 'zh-hant' || lower === 'zh-tw' || lower === 'zh-hk') return 'zh-Hant';
  if (lower.startsWith('zh')) return 'zh-CN';
  if (lower.startsWith('en')) return 'en';
  if (lower.startsWith('ja')) return 'ja';
  if (lower.startsWith('ko')) return 'ko';
  if (lower.startsWith('pt')) return 'pt-BR';
  return raw;
}

async function call(signal: AbortSignal, path: string, body?: object, method?: string): Promise<Record<string, unknown>> {
  const response = await fetch(path, {
    method: method ?? (body ? 'POST' : 'GET'),
    body: body && JSON.stringify(body),
    headers: body ? { ...authHeaders(), 'Content-Type': 'application/json' } : authHeaders(),
    signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (response.status === 401) handleUnauthorized();
  if (!response.ok) {
    let blockers: string[] = [];
    let code: string | undefined;
    let detail: string | undefined;
    try {
      const envelope = object(await response.json());
      if (Array.isArray(envelope?.blockers)) {
        blockers = envelope.blockers.filter((item): item is string => typeof item === 'string').slice(0, 8);
      }
      if (typeof envelope?.plugin_error_code === 'string') code = envelope.plugin_error_code;
      if (typeof envelope?.error === 'string') detail = envelope.error;
    } catch { /* ignore non-JSON error bodies */ }
    const failure: ApiFailure = Object.assign(new Error('Provider account request failed'), {
      status: response.status,
      blockers,
      ...(code ? { code } : {}),
      ...(detail ? { detail } : {}),
    });
    throw failure;
  }
  const envelope = object(await response.json());
  const data = object(envelope?.data);
  if (envelope?.success !== true || !data) throw new Error('Invalid provider account response');
  return data;
}

const warmupConfig = '/api/maintenance/warmup/config';

export async function getWarmup(signal: AbortSignal) {
  return readWarmup(await call(signal, warmupConfig));
}

export async function startWarmup(signal: AbortSignal, requestId: string, plan: ManualPlan) {
  const result = await call(signal, '/api/maintenance/warmup/manual', { confirm: true, requestId, ...plan });
  return acceptedRun(result, requestId, plan.targets.length);
}

export async function saveWarmup(signal: AbortSignal, expectedRevision: number, plan: WarmupPlan | null) {
  const result = await call(signal, warmupConfig, { expectedRevision, confirm: true, enabled: !!plan, plan }, 'PUT');
  return savedSchedule(result, expectedRevision, plan);
}

export async function getWarmupRun(signal: AbortSignal, run: MaintenanceRunView, targets: WarmupTarget[]) {
  const result = await call(signal, '/api/maintenance/records/' + encodeURIComponent(run.id));
  return checkedDetail(result, run, targets);
}

/** Account-selected, metadata-only preview. Do not fall back to a full channel read on older servers. */
export async function getSharedConnection(signal: AbortSignal, accountId: string) {
  return call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(accountId)}/shared-connection`);
}

/** Administrative usage jobs use the same scoped envelope, with retries controlled by the operator. */
export async function usageJobRequest(signal: AbortSignal, jobId: string, action: 'start' | 'read' | 'cancel',
  accounts: readonly { id: string; revision: number; generation: number }[]) {
  if (!UUID.test(jobId)) throw new Error('Invalid usage job ID');
  const base = ACCOUNT_PATH + '/usage-jobs';
  const data = action === 'start'
    ? await call(signal, base, { idempotency_key: jobId, accounts })
    : action === 'cancel' ? await call(signal, base + '/' + jobId + '/cancel', {})
      : await call(signal, base + '/' + jobId);
  return data.job;
}

/** Query or explicitly replace the native per-account conversation attempt limit. */
export async function accountRpmPolicy(signal: AbortSignal, id: string, change?: {
  expected_account_revision: number; expected_policy_revision: number; max_rpm: number;
}): Promise<{ policy_revision:number; max_rpm:number; storage_supports_enable:boolean;
  observation?: { checkedAt: number; counted: number };
}> {
  if (!UUID.test(id) || (change && (!Number.isSafeInteger(change.expected_account_revision) || change.expected_account_revision < 1 ||
    !Number.isSafeInteger(change.expected_policy_revision) || change.expected_policy_revision < 0 ||
    !Number.isInteger(change.max_rpm) || change.max_rpm < 0 || change.max_rpm > 600))) throw new Error('Invalid RPM policy request');
  const p=await call(signal, ACCOUNT_PATH+'/'+id+'/rpm-policy', change, change?'PUT':'GET');
  if (p.account_id !== id || p.scope!=='native_plugin_conversation_attempts' || p.window_ms!==60000 ||
    p.external_executor_when_enabled!=='blocked' || p.waiting_supported!==false ||
    typeof p.policy_revision!=='number' || !Number.isSafeInteger(p.policy_revision) || p.policy_revision<0 ||
    typeof p.max_rpm!=='number' || !Number.isInteger(p.max_rpm) || p.max_rpm<0 || p.max_rpm>600 ||
    typeof p.storage_supports_enable!=='boolean' || (change && (p.max_rpm!==change.max_rpm || p.policy_revision!==change.expected_policy_revision+1))) {
    throw new Error('Invalid RPM policy receipt');
  }
  const policy = {policy_revision:p.policy_revision,max_rpm:p.max_rpm,storage_supports_enable:p.storage_supports_enable};
  if (p.window_observation == null) return policy; // Includes older deployments without observations.
  const obs = object(p.window_observation);
  if (!p.storage_supports_enable || p.max_rpm === 0 ||
      typeof obs?.checked_at_ms !== 'number' || !Number.isSafeInteger(obs.checked_at_ms) ||
      obs.checked_at_ms <= 0 || obs.checked_at_ms > 8.64e15 ||
      typeof obs.counted_attempts !== 'number' || !Number.isInteger(obs.counted_attempts) ||
      obs.counted_attempts < 0 || obs.counted_attempts > 600) throw new Error('Invalid RPM observation');
  return {...policy, observation:{checkedAt:obs.checked_at_ms, counted:obs.counted_attempts}};
}

/** Preserve the old account envelope, projecting only profile strings from
 * a single receipt with the exact current registry identity. Duplicate/stale
 * receipts or an older server simply leave the account profile unavailable. */
export function readDisplayProfileForIdentity(row: {
  id: unknown; tenant_id: unknown; provider: unknown; revision: unknown; generation: unknown;
}, receipts: readonly unknown[]): AccountDisplayProfile | undefined {
  if (typeof row.id !== 'string' || !UUID.test(row.id) || typeof row.tenant_id !== 'string' ||
      typeof row.provider !== 'string' || !PROVIDER_ID.test(row.provider) ||
      typeof row.revision !== 'number' || !Number.isSafeInteger(row.revision) || row.revision < 1 ||
      typeof row.generation !== 'number' || !Number.isSafeInteger(row.generation) || row.generation < 1) return undefined;
  const matching = receipts.map(object).filter(receipt => receipt?.account_id === row.id);
  if (matching.length !== 1) return undefined;
  const receipt = matching[0]!;
  if (receipt.tenant_id !== row.tenant_id || receipt.provider !== row.provider ||
      receipt.revision !== row.revision || receipt.generation !== row.generation) return undefined;
  const field = (value: unknown): string | undefined => {
    if (typeof value !== 'string' || !value.trim() || value.length > 320 ||
        Array.from(value).length > 128 || Array.from(value).some(char => {
          const code = char.charCodeAt(0);
          return code < 32 || (code >= 127 && code <= 159);
        }) ||
        /^(bearer |sk-|eyj)/i.test(value) || value.includes('://')) return undefined;
    return value.trim();
  };
  const name = field(receipt.name);
  const nickname = field(receipt.nickname);
  const rawEmail = field(receipt.email);
  const email = rawEmail && /^[^\s@]+@[^\s@]+$/.test(rawEmail) ? rawEmail : undefined;
  return name || nickname || email ? { name, nickname, email } : undefined;
}

function attachDisplayProfile(account: unknown, receipts: readonly unknown[]): unknown {
  const row = object(account);
  if (!row) return account;
  // Never keep arbitrary profile data injected into the account envelope.
  const clean = { ...row };
  delete clean.display_profile;
  if (row.status === 'pending_login' || row.status === 'revoked' || object(row.credential)?.present !== true) return clean;
  const profile = readDisplayProfileForIdentity({
    id: row.id, tenant_id: row.tenant_id, provider: row.provider,
    revision: row.revision, generation: row.generation,
  }, receipts);
  if (profile) clean.display_profile = profile;
  return clean;
}

export async function listProviderAccounts(signal: AbortSignal, query?: {
  provider?: string; status?: string; q?: string; limit?: number; offset?: number;
}): Promise<{ accounts: unknown[]; total?: number; matchedIds?: string[]; summary?: Record<string, unknown> }> {
  let path = ACCOUNT_PATH;
  if (query) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== '') params.set(key, String(value));
    }
    const qs = params.toString();
    if (qs) path = `${ACCOUNT_PATH}?${qs}`;
  }
  const data = await call(signal, path);
  if (!Array.isArray(data.accounts)) throw new Error('Invalid account list');
  return {
    accounts: data.accounts.map(account => attachDisplayProfile(account,
      Array.isArray(data.account_profiles) ? data.account_profiles : [])),
    total: typeof data.total === 'number' ? data.total : undefined,
    matchedIds: Array.isArray(data.matched_ids) ? data.matched_ids.filter((id): id is string => typeof id === 'string') : undefined,
    summary: object(data.summary),
  };
}

export async function listPreEnrollments(signal: AbortSignal): Promise<PreEnrollment[]> {
  const data = await call(signal, PRE_ENROLLMENTS_PATH);
  const { accounts } = data;
  if (!Array.isArray(accounts) || accounts.length > 128 || !accounts.every(isPreEnrollment) ||
      new Set(accounts.map(row => row.id)).size !== accounts.length ||
      new Set(accounts.map(row => row.instance_id)).size > 1) {
    throw new Error('Invalid model pre-enrollment list');
  }
  return accounts;
}

export const CREATE_OPTIONS_PATH = `${ACCOUNT_PATH}/create-options`;

function readProviderOptions(value: unknown): ProviderOption[] | null {
  if (!Array.isArray(value) || value.length > 256) return null;
  const out: ProviderOption[] = [];
  for (const entry of value) {
    const row = object(entry);
    if (!row || typeof row.provider !== 'string' || !PROVIDER_ID.test(row.provider)) return null;
    if (!Array.isArray(row.source_locks) || !row.source_locks.every(isSourceEvidence)) return null;
    const preRaw = row.pre_enrollments === undefined ? [] : row.pre_enrollments;
    if (!Array.isArray(preRaw) || !preRaw.every(isPreEnrollment)) return null;
    out.push({
      provider: row.provider,
      label: typeof row.label === 'string' && row.label.length > 0 ? row.label : undefined,
      version: typeof row.version === 'string' && row.version.length > 0 ? row.version : undefined,
      family: typeof row.family === 'string' && row.family.length > 0 ? row.family : undefined,
      runtimeAuthorized: row.runtime_authorized === true,
      sourceLocks: row.source_locks,
      preEnrollments: preRaw,
    });
  }
  return out;
}

/**
 * 降级拼装：与插件页同一数据源（/api/plugins/sources + /api/plugins/installs）取
 * 「已安装的 provider 插件」；同源原包来源与预登记按 plugin_id 精确匹配。
 */
async function composeCreateProviders(signal: AbortSignal): Promise<ProviderOption[]> {
  const [sources, installs, locks, preEnrollments] = await Promise.all([
    listPluginSources(signal),
    listPluginInstalls(signal),
    listPluginSourceLocks(signal),
    listPreEnrollments(signal),
  ]);
  const rows = buildPluginRows(sources, installs, []);
  const providers: ProviderOption[] = [];
  const seen = new Set<string>();
  for (const install of installs) {
    if (install.state === 'uninstalled' || seen.has(install.plugin_id)) continue;
    // Match the backend create-options contract: an actually installed agent/web
    // version determines the family, never a catalogue label or an orphan default.
    const active = install.active_version ? install.versions[install.active_version] : undefined;
    const record = active?.installed ? active : Object.keys(install.versions).sort().reverse()
      .map(version => install.versions[version]).find(version => version.installed);
    if (!record || (record.category !== 'agent' && record.category !== 'web')) continue;
    seen.add(install.plugin_id);
    const provider = install.plugin_id;
    const matches = rows.filter(row => row.installed === true && row.entryId === provider
      && row.family === record.category && row.sourceName === record.source_id && row.version === record.version);
    const sourceLocks = locks.filter(lock => lock.id === provider);
    providers.push({
      provider,
      label: matches.length === 1 ? matches[0].name : provider,
      version: record.version,
      family: record.category,
      runtimeAuthorized: install.runtime_authorized === true,
      sourceLocks,
      preEnrollments: preEnrollments.filter(pre => pre.status === 'pre_enrolled' &&
        sourceLocks.some(lock => sameEvidence(pre.source_lock, lock))),
    });
  }
  return providers.sort((a, b) => (a.label ?? a.provider).localeCompare(b.label ?? b.provider));
}

/**
 * 添加账号第 1 步的提供商列表：来自插件页已安装的 provider 插件（与供应渠道无关）。
 * 优先读后端 create-options；后端未提供（404/405）时按插件页同一数据源降级拼装。
 */
export async function listCreateProviders(signal: AbortSignal): Promise<ProviderOption[]> {
  try {
    const data = await call(signal, CREATE_OPTIONS_PATH);
    const providers = readProviderOptions(data.providers);
    if (!providers) throw new Error('Invalid create options');
    return providers;
  } catch (error) {
    const status = failureStatus(error);
    if (status !== 404 && status !== 405) throw error;
  }
  return composeCreateProviders(signal);
}

export async function createProviderAccount(
  signal: AbortSignal,
  input: { provider: string; lock: PluginSourceMatch; preEnrollment?: PreEnrollment; tenant: string; label?: string; group?: string },
): Promise<Account> {
  const payload: Record<string, unknown> = {
    provider: input.provider,
    source_lock: input.lock,
  };
  if (input.preEnrollment) {
    payload.pre_enroll_account_id = input.preEnrollment.id;
    payload.expected_pre_enroll_revision = input.preEnrollment.revision;
  }
  if (input.tenant.trim() !== '') payload.tenant_id = input.tenant.trim();
  if (input.label?.trim()) payload.label = input.label.trim();
  if (input.group?.trim()) payload.group = input.group.trim();
  const { account } = await call(signal, ACCOUNT_PATH, payload);
  if (!isAccount(account)) throw new Error('Invalid provider account receipt');
  return account;
}

export async function discoverLoginMethods(signal: AbortSignal, accountId: string, locale?: string): Promise<unknown[]> {
  const normalized = normalizeLoginLocale(locale);
  const suffix = normalized ? `?${new URLSearchParams({ locale: normalized })}` : '';
  const data = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(accountId)}/login-methods${suffix}`);
  return Array.isArray(data.methods) ? data.methods : [];
}

export type ProviderLoginDiscoveryResult = {
  provider: string;
  hasInstalledPlugin: boolean;
  methods: unknown[];
  unavailableReason?: string;
};

export async function discoverProviderLoginMethods(
  signal: AbortSignal,
  provider: string,
  locale?: string,
): Promise<ProviderLoginDiscoveryResult> {
  const params = new URLSearchParams({ provider });
  const normalized = normalizeLoginLocale(locale);
  if (normalized) params.set('locale', normalized);
  const data = await call(signal, `${ACCOUNT_PATH}/login-methods?${params.toString()}`);
  return {
    provider: typeof data.provider === 'string' ? data.provider : provider,
    hasInstalledPlugin: data.has_installed_plugin === true,
    methods: Array.isArray(data.methods) ? data.methods : [],
    unavailableReason: typeof data.unavailable_reason === 'string' ? data.unavailable_reason : undefined,
  };
}

export async function refreshLoginPrompts(
  signal: AbortSignal,
  provider: string,
  methodIndex: number,
  inputs: Record<string, string>,
  locale?: string,
): Promise<unknown[]> {
  const normalized = normalizeLoginLocale(locale);
  const data = await call(signal, `${ACCOUNT_PATH}/login-prompts`, {
    provider,
    methodIndex,
    inputs,
    ...(normalized ? { locale: normalized } : {}),
  });
  return Array.isArray(data.prompts) ? data.prompts : [];
}

export type BatchImportResult = {
  batch: true;
  total: number;
  added: number;
  updated: number;
  skipped: number;
  other_provider_skipped: number;
  failed: number;
  errors: { index: number; name?: string; error: string }[];
  accounts: Account[];
};

export async function batchImportCredentialBundle(
  signal: AbortSignal,
  payload: {
    provider: string;
    content: string;
    bundlePassword?: string;
    labelPrefix?: string;
    group?: string;
  },
): Promise<BatchImportResult> {
  const data = await call(signal, `${ACCOUNT_PATH}/batch-import`, payload);
  return {
    batch: true,
    total: typeof data.total === 'number' ? data.total : 0,
    added: typeof data.added === 'number' ? data.added : 0,
    updated: typeof data.updated === 'number' ? data.updated : 0,
    skipped: typeof data.skipped === 'number' ? data.skipped : 0,
    other_provider_skipped: typeof data.other_provider_skipped === 'number' ? data.other_provider_skipped : 0,
    failed: typeof data.failed === 'number' ? data.failed : 0,
    errors: Array.isArray(data.errors) ? data.errors as BatchImportResult['errors'] : [],
    accounts: Array.isArray(data.accounts) ? data.accounts.filter(isAccount) : [],
  };
}

export type ZcodeScanAccount = {
  id: string;
  provider: string;
  name: string;
  email: string;
  sourceFile: string;
  encrypted: boolean;
  decryptable: boolean;
  importable: boolean;
  reason?: string;
};

export type ZcodeScanReport = {
  found: boolean;
  provider: string;
  directory?: string;
  total: number;
  importableCount: number;
  accounts: ZcodeScanAccount[];
  reason?: string;
};

export async function scanZcodeSwitch(signal: AbortSignal, provider: 'zcode' | 'zcode-intl'): Promise<ZcodeScanReport> {
  const res = await fetch(`/api/import/zcode-switch?${new URLSearchParams({ provider })}`, {
    headers: authHeaders(),
    signal,
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) throw new Error('zcode-switch scan failed');
  const envelope = object(await res.json());
  const data = object(envelope?.data);
  if (!data) throw new Error('Invalid zcode-switch scan response');
  return data as unknown as ZcodeScanReport;
}

export async function importZcodeSwitch(
  signal: AbortSignal,
  payload: { provider: 'zcode' | 'zcode-intl'; ids: string[]; labelPrefix?: string; group?: string },
): Promise<BatchImportResult> {
  const res = await fetch('/api/import/zcode-switch', {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) throw new Error('zcode-switch import failed');
  const envelope = object(await res.json());
  const data = object(envelope?.data);
  if (!data) throw new Error('Invalid zcode-switch import response');
  return data as unknown as BatchImportResult;
}

export type CcSwitchProviderItem = {
  id: string;
  appType: string;
  name: string;
  notes: string;
  baseUrl: string;
  apiKey: string;
  protocol: string;
  models: string[];
  modelMappings: { alias: string; target: string }[];
  importable: boolean;
  reason: string;
};

export type CcSwitchScanReport = {
  available: boolean;
  reason: string;
  total: number;
  providers: CcSwitchProviderItem[];
};

export async function scanCcSwitch(signal: AbortSignal): Promise<CcSwitchScanReport> {
  const res = await fetch('/api/import/cc-switch', {
    headers: authHeaders(),
    signal,
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) throw new Error('cc-switch scan failed');
  const envelope = object(await res.json());
  const data = object(envelope?.data);
  if (!data) throw new Error('Invalid cc-switch scan response');
  return data as unknown as CcSwitchScanReport;
}

export async function startLogin(
  signal: AbortSignal,
  account: Pick<Account, 'id' | 'revision'>,
  options?: { methodIndex?: number; inputs?: Record<string, string>; mode?: string; locale?: string },
): Promise<{ outcome: 'challenge' | 'authorized'; session?: Session; account?: Account }> {
  const payload: Record<string, unknown> = { expected_revision: account.revision };
  if (options?.methodIndex !== undefined) payload.method_index = options.methodIndex;
  const inputs = Object.fromEntries(Object.entries(options?.inputs ?? {}).filter(([, value]) => value !== ''));
  if (Object.keys(inputs).length > 0) payload.inputs = inputs;
  if (options?.mode) payload.mode = options.mode;
  const normalizedLocale = normalizeLoginLocale(options?.locale);
  if (normalizedLocale) payload.locale = normalizedLocale;
  const data = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(account.id)}/login`, payload);
  if (data.outcome === 'challenge') {
    if (!isSession(data.session) || data.session.phase !== 'pending') throw new Error('Invalid login challenge receipt');
    return { outcome: 'challenge', session: data.session };
  }
  if (data.outcome === 'authorized') {
    if (!isAccount(data.account) || data.account.id !== account.id) throw new Error('Invalid login completion receipt');
    return { outcome: 'authorized', account: data.account };
  }
  throw new Error('Invalid login outcome');
}

export async function importCredential(
  signal: AbortSignal,
  account: Pick<Account, 'id' | 'revision'>,
  source: {
    source: 'desktop' | 'manual' | 'file' | 'file_base64' | 'guest';
    methodIndex?: number;
    inputs?: Record<string, string>;
    authFileContent?: string;
    authFileB64?: string;
    authFileName?: string;
    bundlePassword?: string;
    guest?: boolean;
  },
): Promise<Account> {
  const payload: Record<string, unknown> = { expected_revision: account.revision, source: source.source };
  if (source.methodIndex !== undefined) payload.method_index = source.methodIndex;
  if (source.inputs && Object.keys(source.inputs).length > 0) payload.inputs = source.inputs;
  if (source.authFileContent !== undefined) payload.auth_file_content = source.authFileContent;
  if (source.authFileB64 !== undefined) payload.auth_file_b64 = source.authFileB64;
  if (source.authFileName !== undefined) payload.auth_file_name = source.authFileName;
  if (source.bundlePassword !== undefined) payload.bundle_password = source.bundlePassword;
  if (source.guest) payload.guest = true;
  const data = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(account.id)}/import`, payload);
  if (data.outcome !== 'authorized' || !isAccount(data.account) || data.account.id !== account.id) {
    throw new Error('Invalid import receipt');
  }
  return data.account;
}

export async function runAccountAction(
  signal: AbortSignal,
  account: Pick<Account, 'id' | 'revision'>,
  action: 'renew' | 'disable' | 'enable' | 'revoke',
): Promise<Account> {
  const data = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(account.id)}/${action}`, {
    expected_revision: account.revision,
  });
  if (!isAccount(data.account) || data.account.id !== account.id) throw new Error('Invalid account action receipt');
  return data.account;
}

/**
 * 物理删除账号记录（销毁服务端凭据、取消进行中的登录会话、写审计）——**不可恢复**，
 * 比 revoke 更重。`expected_revision` 是并发护栏：账号在别处被改过 → 409，不会误删。
 * 成功回执是被删账号的删除前视图（`data.account`），校验 id 与入参一致。
 */
export async function deleteProviderAccount(
  signal: AbortSignal,
  account: Pick<Account, 'id' | 'revision'>,
): Promise<Account> {
  const data = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(account.id)}`, {
    expected_revision: account.revision,
  }, 'DELETE');
  if (!isAccount(data.account) || data.account.id !== account.id) throw new Error('Invalid account delete receipt');
  return data.account;
}

/** 读取单个账号的当前状态（失败重查：只重新读取服务端状态，不改写）。 */
export async function getProviderAccount(
  signal: AbortSignal,
  accountId: string,
): Promise<Account> {
  const data = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(accountId)}`);
  const account = attachDisplayProfile(data.account, [data.account_profile]);
  if (!isAccount(account) || account.id !== accountId) throw new Error('Invalid account receipt');
  return account;
}

/** Reads only AIGX's saved account record; never invokes the provider usage runner. */
export async function getAccountDetailReadings(signal:AbortSignal, expected:Pick<Account,'id'|'provider'|'tenant_id'|'generation'>) {
  const data = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(expected.id)}`);
  if (!isAccount(data.account) || data.account.id !== expected.id || data.account.provider !== expected.provider
      || data.account.tenant_id !== expected.tenant_id || data.account.generation !== expected.generation) {
    return { usage:null, bodyPhases:[], usageFields:null as Record<string, unknown> | null };
  }
  // The persisted UsageReceipt is flat; unlike the live response it has no
  // nested usage object. Use the same validated, generation-scoped projection.
  const usage = readUsageSnapshot(data.usage_snapshot, expected.generation);
  const windows = usage?.supported ? readQuotaWindows(data.window_readings) : [];
  return {
    usage,
    bodyPhases: readLocalBodyPhases(data),
    usageFields: usage?.supported && (usage.balance !== null || windows.length)
      ? { ...(usage.balance !== null ? { balance: usage.balance } : {}),
          ...(usage.unit ? { unit: usage.unit } : {}), ...(windows.length ? { windows } : {}) } as Record<string, unknown>
      : null,
  };
}
export type AccountUsageHistoryResult = { kind: 'stale' } | {
  kind: 'ready'; records: DailyUsage[]; retentionDays: number; includesJobReceipts: boolean;
};

/** Read the saved daily window observations for the exact current account generation. */
export async function getAccountUsageHistory(signal: AbortSignal, expected: Pick<Account, 'id' | 'provider' | 'tenant_id' | 'generation'>): Promise<AccountUsageHistoryResult> {
  const data = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(expected.id)}/usage/history`);
  const belongs = (row: Record<string, unknown>) => row.account_id === expected.id && row.provider === expected.provider
    && row.tenant_id === expected.tenant_id && row.generation === expected.generation;
  if (!belongs(data)) return { kind: 'stale' };
  if (data.retention_days !== 14 || !Array.isArray(data.records) || data.records.length > data.retention_days) {
    throw new Error('Invalid account usage history');
  }
  const records: DailyUsage[] = [];
  const now = Date.now();
  const firstDay = Math.floor(now / 86400_000) - (data.retention_days - 1);
  let previousDay = Infinity;
  for (const raw of data.records) {
    const row = parseDailyUsage(raw);
    if (!row) throw new Error('Invalid account usage observation');
    if (!belongs(row)) return { kind: 'stale' };
    // The API emits at most one record per UTC observation date, newest first.
    const day = Math.floor(row.checked_at_ms / 86400_000);
    if (row.checked_at_ms > now || day < firstDay) throw new Error('Account usage observation outside retained dates');
    if (day >= previousDay) throw new Error('Invalid account usage history ordering');
    records.push(row);
    previousDay = day;
  }
  if (data.job_receipt_retention_ms !== undefined && data.job_receipt_retention_ms !== 86_400_000) {
    throw new Error('Invalid usage job retention');
  }
  return { kind: 'ready', records, retentionDays: data.retention_days, includesJobReceipts: data.job_receipt_retention_ms === 86_400_000 };
}

/** 设置/清空管理员备注名与自定义分组（PATCH /:id；空串与 null 等价于清空）。 */
export async function updateAccountMeta(
  signal: AbortSignal,
  account: Pick<Account, 'id' | 'revision'>,
  patch: { label?: string | null; group?: string | null },
): Promise<Account> {
  const body: Record<string, unknown> = { expected_revision: account.revision };
  if (patch.label !== undefined) body.label = patch.label;
  if (patch.group !== undefined) body.group = patch.group;
  const { account: result } = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(account.id)}`, body, 'PATCH');
  if (!isAccount(result) || result.id !== account.id) throw new Error('Invalid label receipt');
  return result;
}

/** 设置/清空管理员备注名（PATCH /:id；空串与 null 等价于清空）。 */
export async function updateAccountLabel(
  signal: AbortSignal,
  account: Pick<Account, 'id' | 'revision'>,
  label: string | null,
): Promise<Account> {
  return updateAccountMeta(signal, account, { label });
}

/**
 * 通用配置写入（A2A 设置弹窗跨页统一保存）：支持备注/分组之外的代理、并发、
 * 限流、User-Agent、按账号查询设置、限流器规则与优先级。返回账号最新视图。
 */
export async function updateAccountConfig(
  signal: AbortSignal,
  account: Pick<Account, 'id' | 'revision'>,
  patch: Omit<AccountConfigPatch, 'expected_revision'>,
): Promise<Account> {
  const body: Record<string, unknown> = { expected_revision: account.revision };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) body[key] = value;
  }
  const data = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(account.id)}`, body, 'PATCH');
  const result = object(data.account);
  if (!result || result.id !== account.id) throw new Error('Invalid account config receipt');
  return result as unknown as Account;
}

export type ProviderUsageItem = {
  dailyUsage?: DailyUsage;
  account_id: string;
  provider?: string;
  supported: boolean;
  reason?: string;
  message?: string;
  usage?: Record<string, unknown>;
};

export type ProviderUsageQuery =
  | { kind: 'unsupported'; reason: string }
  | { kind: 'supported'; results: ProviderUsageItem[] };

function parseUsageItem(row: unknown): ProviderUsageItem | null {
  const entry = object(row);
  if (!entry || typeof entry.account_id !== 'string') return null;
  const data = object(entry.usage) ?? undefined;
  const usage = data && Array.isArray(entry.window_readings)
    ? { ...data, windows: readQuotaWindows(entry.window_readings) } : data;
  return {
    account_id: entry.account_id,
    provider: typeof entry.provider === 'string' ? entry.provider : undefined,
    supported: entry.supported === true,
    ...(entry.supported === true && entry.daily_usage ? {dailyUsage:parseDailyUsage(entry.daily_usage)} : {}),
    reason: typeof entry.reason === 'string' ? entry.reason : undefined,
    message: typeof entry.message === 'string' ? entry.message : undefined,
    usage,
  };
}

/** 查询全部账号的余额/用量；后端不支持时返回明确的 unsupported，不填假 0。 */
export async function queryProviderUsage(signal: AbortSignal): Promise<ProviderUsageQuery> {
  const data = await call(signal, `${ACCOUNT_PATH}/usage`);
  if (data.supported === false) {
    return {
      kind: 'unsupported',
      reason: typeof data.reason === 'string' && data.reason ? data.reason : 'provider_usage_query_unsupported',
    };
  }
  if (data.supported === true && Array.isArray(data.results)) {
    const results = data.results.map(parseUsageItem).filter((item): item is ProviderUsageItem => item !== null);
    return { kind: 'supported', results };
  }
  throw new Error('Invalid provider usage response');
}

/** 查询单个账号的余额/用量。 */
export async function querySingleAccountUsage(signal: AbortSignal, accountId: string): Promise<ProviderUsageItem> {
  const data = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(accountId)}/usage`);
  const parsed = parseUsageItem(data);
  if (!parsed) throw new Error('Invalid account usage response');
  return parsed;
}

/* ─── 连接数（账号级活跃连接）────────────────────────────── */

export type AccountConnections = { account_id: string; active: number };

const CONNECTIONS_LIMIT = 512;

/**
 * 读账号级活跃连接数（`{data:{connections:[{account_id,active}]}}`）。
 *
 * 后端只列 active>0 的账号：**不在列表里 ≠ 0**，页面据此显示「—」而不是 0
 * （把一个没读到/没列出的值画成 0 会被读成「这个账号没在用」）。
 * 形状不对整批丢弃并抛错，绝不猜测性补 0。
 */
export async function listAccountConnections(signal: AbortSignal): Promise<AccountConnections[]> {
  const data = await call(signal, `${ACCOUNT_PATH}/connections`);
  if (!Array.isArray(data.connections) || data.connections.length > CONNECTIONS_LIMIT) {
    throw new Error('Invalid connections response');
  }
  const seen = new Set<string>();
  const out: AccountConnections[] = [];
  for (const entry of data.connections) {
    const row = object(entry);
    if (!row || typeof row.account_id !== 'string' || !UUID.test(row.account_id)) throw new Error('Invalid connections response');
    if (typeof row.active !== 'number' || !Number.isSafeInteger(row.active) || row.active < 0) throw new Error('Invalid connections response');
    if (seen.has(row.account_id)) throw new Error('Invalid connections response');
    seen.add(row.account_id);
    out.push({ account_id: row.account_id, active: row.active });
  }
  return out;
}

/* ─── 用量快照（最近一轮）──────────────────────────────── */

export type UsageSnapshotItem = {
  dailyUsage?: DailyUsage;
  account_id: string;
  provider?: string;
  supported: boolean;
  reason?: string;
  /** 后端这次实际给出的标量字段；仅供展示，不参与任何判定。 */
  fields?: Record<string, unknown>;
};

export type UsageSnapshot = { at: number | null; results: UsageSnapshotItem[] };

const SNAPSHOT_LIMIT = 512;

/**
 * 读「最近一轮用量快照」（与手动「查询余额」并列的信息，不替换它）。
 *
 * `at` 为 null = 还没有任何一轮快照（如实显示，不伪造时间）；`results` 里每个账号的
 * `fields` 只透传给展示层，读不到就当作没有读数。
 */
export async function getUsageSnapshot(signal: AbortSignal, accountId?: string): Promise<UsageSnapshot> {
  if (accountId !== undefined && !UUID.test(accountId)) throw new Error('Invalid usage snapshot account');
  const suffix = accountId === undefined ? '' : `?${new URLSearchParams({ account_id: accountId })}`;
  const data = await call(signal, `${ACCOUNT_PATH}/usage/snapshot${suffix}`);
  const at = data.at;
  if (at !== null && (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0)) {
    throw new Error('Invalid usage snapshot response');
  }
  if (!Array.isArray(data.results) || data.results.length > SNAPSHOT_LIMIT) {
    throw new Error('Invalid usage snapshot response');
  }
  const results: UsageSnapshotItem[] = [];
  for (const entry of data.results) {
    const row = object(entry);
    if (!row || typeof row.account_id !== 'string' || typeof row.supported !== 'boolean') {
      throw new Error('Invalid usage snapshot response');
    }
    results.push({
      account_id: row.account_id,
      provider: typeof row.provider === 'string' ? row.provider : undefined,
      supported: row.supported,
      ...(row.supported && row.daily_usage ? {dailyUsage:parseDailyUsage(row.daily_usage)} : {}),
      reason: typeof row.reason === 'string' ? row.reason : undefined,
      fields: object(row.fields) ?? undefined,
    });
  }
  return { at, results };
}

/* ─── 分组 CRUD ─────────────────────────────────────────── */

export type AccountGroup = {
  name: string;
  order: number;
  account_count: number;
  /** 乐观并发用的修订号（后端给了才带；没给就是 undefined，请求里不带该字段）。 */
  revision?: string | number;
};

const GROUP_LIMIT = 256;
function isGroupRevision(value: unknown): value is string | number {
  return typeof value === 'string' ? /^[0-9a-f]{64}$/.test(value)
    : typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function parseGroups(value: unknown): AccountGroup[] {
  if (!Array.isArray(value) || value.length > GROUP_LIMIT) throw new Error('Invalid account groups response');
  const seen = new Set<string>();
  const out: AccountGroup[] = [];
  for (const entry of value) {
    const row = object(entry);
    if (!row || typeof row.name !== 'string' || row.name.trim() === '' || row.name.length > 64) {
      throw new Error('Invalid account groups response');
    }
    if (seen.has(row.name)) throw new Error('Invalid account groups response');
    if (typeof row.order !== 'number' || !Number.isSafeInteger(row.order)) throw new Error('Invalid account groups response');
    if (typeof row.account_count !== 'number' || !Number.isSafeInteger(row.account_count) || row.account_count < 0) {
      throw new Error('Invalid account groups response');
    }
    seen.add(row.name);
    out.push({
      name: row.name,
      order: row.order,
      account_count: row.account_count,
      ...(isGroupRevision(row.revision) ? { revision: row.revision } : {}),
    });
  }
  return out;
}

/** 分组名进 URL 前统一编码（旧名在后端可能是任意字符，encodeURIComponent 保证路径不变形）。 */
export function groupPath(name: string): string {
  return `${ACCOUNT_PATH}/groups/${encodeURIComponent(name)}`;
}

export async function listAccountGroups(signal: AbortSignal): Promise<AccountGroup[]> {
  const data = await call(signal, `${ACCOUNT_PATH}/groups`);
  return parseGroups(data.groups);
}

/** 新建分组；返回后端的最新分组列表（不在前端拼一遍）。 */
export async function createAccountGroup(signal: AbortSignal, name: string): Promise<AccountGroup[]> {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 64) throw new Error('Invalid group name');
  const data = await call(signal, `${ACCOUNT_PATH}/groups`, { name: trimmed });
  return parseGroups(data.groups);
}

/** 重命名 / 调整组顺序；返回后端的最新分组列表。 */
export async function updateAccountGroup(
  signal: AbortSignal,
  current: string,
  patch: { name?: string; order?: number; expected_revision?: string | number },
): Promise<AccountGroup[]> {
  const body: Record<string, unknown> = {};
  if (patch.name !== undefined) {
    const trimmed = patch.name.trim();
    if (!trimmed || trimmed.length > 64) throw new Error('Invalid group name');
    body.name = trimmed;
  }
  if (patch.order !== undefined) {
    if (!Number.isSafeInteger(patch.order) || patch.order < 0) throw new Error('Invalid group order');
    body.order = patch.order;
  }
  if (Object.keys(body).length === 0) throw new Error('Empty group update');
  if (patch.expected_revision !== undefined) {
    if (!isGroupRevision(patch.expected_revision)) throw new Error('Invalid group revision');
    body.expected_revision = patch.expected_revision;
  }
  const data = await call(signal, groupPath(current), body, 'PATCH');
  return parseGroups(data.groups);
}

/** 删除分组（后端只清空该组账号的分组标签，不删账号）；返回最新分组列表。 */
export async function deleteAccountGroup(signal: AbortSignal, name: string): Promise<AccountGroup[]> {
  const data = await call(signal, groupPath(name), undefined, 'DELETE');
  return parseGroups(data.groups);
}

/** 整队重排（queue 必须是当前全部账号 id 的排列）；返回重排后的完整列表。 */
export async function reorderAccounts(signal: AbortSignal, queue: string[]): Promise<Account[]> {
  const { accounts } = await call(signal, `${ACCOUNT_PATH}/reorder`, { queue });
  if (!Array.isArray(accounts) || !accounts.every(isAccount) || accounts.length === 0 && queue.length > 0) {
    throw new Error('Invalid reorder receipt');
  }
  return accounts as Account[];
}

/** 批量启用/停用/撤销；逐项以 expected_revision 栅栏，失败逐项返回 error 码。 */
export async function batchAccounts(
  signal: AbortSignal,
  action: BatchActionKind,
  items: { id: string; expectedRevision: number }[],
): Promise<BatchItemOutcome[]> {
  const { results } = await call(signal, `${ACCOUNT_PATH}/batch`, {
    action,
    items: items.map(item => ({ id: item.id, expected_revision: item.expectedRevision })),
  });
  const expected = new Set(items.map(item => item.id));
  if (!Array.isArray(results) || expected.size !== items.length || results.length !== expected.size) throw new Error('Invalid batch receipt');
  return results.map(row => {
    const entry = object(row);
    if (!entry || typeof entry.id !== 'string' || !expected.delete(entry.id) || typeof entry.ok !== 'boolean') throw new Error('Invalid batch receipt');
    if (entry.ok === true) {
      if (!isAccount(entry.account) || entry.account.id !== entry.id) throw new Error('Invalid batch receipt');
      return { id: entry.id, ok: true, account: entry.account };
    }
    return { id: entry.id, ok: false, error: typeof entry.error === 'string' ? entry.error : 'unknown' };
  });
}

/** 刷新单个账号 Token（A2A refresh；AIGX 与 renew 同一流程，要求当前 revision）。 */
export async function refreshProviderAccount(
  signal: AbortSignal,
  account: Pick<Account, 'id' | 'revision'>,
): Promise<Account> {
  const data = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(account.id)}/refresh`, {
    expected_revision: account.revision,
  });
  if (!isAccount(data.account) || data.account.id !== account.id) throw new Error('Invalid refresh receipt');
  return data.account;
}

export type RefreshExpiringResult = {
  results: BatchItemOutcome[];
  candidates: number;
  refreshed: number;
  failed: number;
  windowMs: number;
};

/** 批量刷新临期令牌（A2A refresh-expiring；window_ms 默认 24h）。 */
export async function refreshExpiringAccounts(signal: AbortSignal, windowMs?: number): Promise<RefreshExpiringResult> {
  const body: Record<string, unknown> = {};
  if (windowMs !== undefined) body.window_ms = windowMs;
  const data = await call(signal, `${ACCOUNT_PATH}/refresh-expiring`, body);
  if (!Array.isArray(data.results) || typeof data.candidates !== 'number' ||
      typeof data.refreshed !== 'number' || typeof data.failed !== 'number' || typeof data.window_ms !== 'number') {
    throw new Error('Invalid refresh-expiring receipt');
  }
  const expectedWindow = Math.min(30 * 86_400_000, Math.max(60_000, windowMs ?? 86_400_000));
  if (data.window_ms !== expectedWindow || data.candidates !== data.results.length) {
    throw new Error('Invalid refresh-expiring receipt');
  }
  const seen = new Set<string>();
  const results: BatchItemOutcome[] = data.results.map(row => {
    const entry = object(row);
    if (!entry || typeof entry.id !== 'string' || !entry.id.trim() || seen.has(entry.id) ||
      typeof entry.ok !== 'boolean') throw new Error('Invalid refresh-expiring receipt');
    seen.add(entry.id);
    if (entry.ok === true) {
      if (!isAccount(entry.account) || entry.account.id !== entry.id || entry.account.status !== 'active' ||
        !entry.account.credential.present || entry.account.credential.version !== entry.account.generation) {
        throw new Error('Invalid refresh-expiring receipt');
      }
      return { id: entry.id, ok: true, account: entry.account };
    }
    return { id: entry.id, ok: false, error: typeof entry.error === 'string' ? entry.error : 'unknown' };
  });
  const refreshed = results.filter(r => r.ok).length;
  if (data.refreshed !== refreshed || data.failed !== results.length - refreshed) throw new Error('Invalid refresh-expiring receipt');
  return { results, candidates: data.candidates, refreshed, failed: data.failed, windowMs: data.window_ms };
}

export type ExportedAccountFile = { id: string; provider: string; credential: string | null; exported_at_ms: number };

/** 导出账号文件（A2A export-files；仅服务端已有凭据，需 confirm:true）。 */
export async function exportAccountFiles(
  signal: AbortSignal,
  selection: { id: string } | { provider: string },
): Promise<{ format: string; accounts: ExportedAccountFile[]; exportedAtMs: number }> {
  const data = await call(signal, `${ACCOUNT_PATH}/export-files`, { confirm: true, ...selection });
  if (data.format !== 'aigx-provider-accounts/v1' || !Array.isArray(data.accounts) || typeof data.exported_at_ms !== 'number') {
    throw new Error('Invalid export receipt');
  }
  const accounts: ExportedAccountFile[] = data.accounts.map(row => {
    const entry = object(row);
    if (!entry || typeof entry.id !== 'string' || typeof entry.provider !== 'string' ||
        !(entry.credential === null || typeof entry.credential === 'string') || typeof entry.exported_at_ms !== 'number') {
      throw new Error('Invalid export receipt');
    }
    return { id: entry.id, provider: entry.provider, credential: entry.credential, exported_at_ms: entry.exported_at_ms };
  });
  return { format: data.format, accounts, exportedAtMs: data.exported_at_ms };
}

export type RevealedCredential = { id: string; provider: string; fields: Array<{ key: string; label: string; value: string }> };

/** 查看单个账号的凭据明文（先 probe 再 confirm，两步都要求管理会话）。 */
export async function probeRevealCredentials(signal: AbortSignal, accountId: string): Promise<{ requiresPassword: boolean; requiresConfirm: boolean }> {
  if (!UUID.test(accountId)) throw new Error('Invalid account ID');
  const data = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(accountId)}/reveal-credentials`, { probe: true });
  return { requiresPassword: data.requiresPassword === true, requiresConfirm: data.requiresConfirm === true };
}

export async function revealCredentials(signal: AbortSignal, accountId: string): Promise<RevealedCredential> {
  if (!UUID.test(accountId)) throw new Error('Invalid account ID');
  const data = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(accountId)}/reveal-credentials`, { confirm: true });
  if (data.id !== accountId || typeof data.provider !== 'string' || !Array.isArray(data.fields)) {
    throw new Error('Invalid reveal receipt');
  }
  const fields = data.fields.map(row => {
    const entry = object(row);
    if (!entry || typeof entry.key !== 'string' || typeof entry.label !== 'string' || typeof entry.value !== 'string') {
      throw new Error('Invalid reveal receipt');
    }
    return { key: entry.key, label: entry.label, value: entry.value };
  });
  return { id: data.id, provider: data.provider, fields };
}

/** 组内相邻上移/下移（A2A move；同 provider 组内交换，到边界返回原顺序）。 */
export async function moveAccount(signal: AbortSignal, accountId: string, direction: 'up' | 'down'): Promise<Account[]> {
  if (!UUID.test(accountId)) throw new Error('Invalid account ID');
  const { accounts } = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(accountId)}/move`, { direction });
  if (!Array.isArray(accounts) || !accounts.every(isAccount)) throw new Error('Invalid move receipt');
  return accounts as Account[];
}

/** 跨页多选：按当前筛选拿全部命中账号 id（A2A selection）。 */
export async function selectAccountIds(signal: AbortSignal, query: { provider?: string; status?: string; q?: string }): Promise<{ ids: string[]; total: number }> {
  const data = await call(signal, `${ACCOUNT_PATH}/selection`, query);
  if (!Array.isArray(data.ids) || !data.ids.every(id => typeof id === 'string') || typeof data.total !== 'number') {
    throw new Error('Invalid selection receipt');
  }
  return { ids: data.ids as string[], total: data.total };
}

export type AccountSortRule = { key: 'manual' | 'priority' | 'expiry'; direction: 'asc' | 'desc'; enabled: boolean };
export type AccountSorting = {
  provider_order: string[];
  account_order: Record<string, string[]>;
  rules: { revision: number; rules: Record<string, AccountSortRule[]>; unsupported_keys: string[] };
};

/** 读取排序规则与顺序（A2A sorting）。 */
export async function getAccountSorting(signal: AbortSignal): Promise<AccountSorting> {
  const data = await call(signal, `${ACCOUNT_PATH}/sorting`);
  const rules = object(data.rules);
  if (!Array.isArray(data.provider_order) || !object(data.account_order) || !rules || typeof rules.revision !== 'number' || !object(rules.rules)) {
    throw new Error('Invalid sorting receipt');
  }
  return {
    provider_order: data.provider_order.filter((item): item is string => typeof item === 'string'),
    account_order: data.account_order as Record<string, string[]>,
    rules: {
      revision: rules.revision,
      rules: rules.rules as Record<string, AccountSortRule[]>,
      unsupported_keys: Array.isArray(rules.unsupported_keys) ? rules.unsupported_keys.filter((k): k is string => typeof k === 'string') : [],
    },
  };
}

/** 保存某个 provider 的排序规则（revision CAS；null 清空）。 */
export async function saveAccountSorting(
  signal: AbortSignal,
  payload: { expected_revision: number; provider: string; rules: AccountSortRule[] | null },
): Promise<AccountSorting> {
  const data = await call(signal, `${ACCOUNT_PATH}/sorting`, payload, 'PUT');
  const rules = object(data.rules);
  if (!Array.isArray(data.provider_order) || !object(data.account_order) || !rules || typeof rules.revision !== 'number' || !object(rules.rules)) {
    throw new Error('Invalid sorting receipt');
  }
  return {
    provider_order: data.provider_order.filter((item): item is string => typeof item === 'string'),
    account_order: data.account_order as Record<string, string[]>,
    rules: {
      revision: rules.revision,
      rules: rules.rules as Record<string, AccountSortRule[]>,
      unsupported_keys: Array.isArray(rules.unsupported_keys) ? rules.unsupported_keys.filter((k): k is string => typeof k === 'string') : [],
    },
  };
}

/** 把已启用规则落为显示顺序（A2A sorting/apply）。 */
export async function applyAccountSorting(signal: AbortSignal): Promise<{ accounts: Account[]; report: unknown }> {
  const data = await call(signal, `${ACCOUNT_PATH}/sorting/apply`, {});
  if (!Array.isArray(data.accounts) || !data.accounts.every(isAccount)) throw new Error('Invalid sorting apply receipt');
  return { accounts: data.accounts as Account[], report: data.report };
}

/** Unlike the legacy global apply endpoint, this fails closed on older servers. */
export async function applyProviderAccountSorting(signal: AbortSignal, provider: string, revision: number, members: string[]) {
  const data = await call(signal, `${ACCOUNT_PATH}/sorting/apply-provider`, {
    provider, expected_revision: revision, expected_members: members,
  });
  const ids = new Set(members);
  if (data.provider !== provider || data.revision !== revision || !Array.isArray(data.order)
    || data.order.length !== members.length || !data.order.every(id => typeof id === 'string' && ids.delete(id))
    || ids.size !== 0) throw new Error('Invalid provider sorting receipt');
  return data.order as string[];
}

export type ProviderGroup = { id: string; name: string; color: string };
export type ProviderGroups = { groups: ProviderGroup[]; assignments: Record<string, string> };

/** 提供商分组（仅展示，不影响路由；A2A provider-groups）。 */
export async function getProviderGroups(signal: AbortSignal): Promise<ProviderGroups> {
  const data = await call(signal, `${ACCOUNT_PATH}/provider-groups`);
  return readProviderGroups(data);
}

export async function saveProviderGroups(signal: AbortSignal, value: ProviderGroups, expected?: ProviderGroups): Promise<ProviderGroups> {
  const data = await call(signal, `${ACCOUNT_PATH}/provider-groups`, expected ? {expected, value} : value, 'PUT');
  return readProviderGroups(data);
}

function readProviderGroups(data: Record<string, unknown>): ProviderGroups {
  if (!Array.isArray(data.groups) || !object(data.assignments)) throw new Error('Invalid provider groups receipt');
  const groups = data.groups.map(row => {
    const entry = object(row);
    if (!entry || typeof entry.id !== 'string' || typeof entry.name !== 'string' || typeof entry.color !== 'string') {
      throw new Error('Invalid provider groups receipt');
    }
    return { id: entry.id, name: entry.name, color: entry.color };
  });
  return { groups, assignments: data.assignments as Record<string, string> };
}

export async function linkPrivateCatalog(
  signal: AbortSignal,
  account: Account,
): Promise<Account> {
  const { account: result } = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(account.id)}/catalog/link`, {
    expected_revision: account.revision,
  });
  if (!isAccount(result) || result.id !== account.id || result.tenant_id !== account.tenant_id ||
    result.provider !== account.provider || result.generation !== account.generation ||
    result.channel_id !== account.channel_id || !sameEvidence(result.source_lock, account.source_lock) ||
    result.revision !== account.revision + 1 || !result.pre_enroll_account_id ||
    result.status !== account.status) throw new Error('Invalid private catalog link receipt');
  return result;
}

export type StepAction = 'submit' | 'poll' | 'callback' | 'sms_send' | 'sms_verify' | 'sms_change_phone';

export async function stepSession(
  signal: AbortSignal,
  account: Pick<Account, 'id' | 'revision'>,
  session: Pick<Session, 'id'>,
  action: StepAction,
  values: Record<string, string>,
  callbackUrl?: string,
  captcha?: Record<string, unknown>,
): Promise<{ outcome: 'challenge' | 'authorized'; session?: Session; account?: Account }> {
  const body: Record<string, unknown> = action === 'callback'
    ? { expected_revision: account.revision, action, callback_url: callbackUrl }
    : { expected_revision: account.revision, action, form_values: values };
  if (captcha) body.captcha = captcha;
  const data = await call(
    signal,
    `${ACCOUNT_PATH}/${encodeURIComponent(account.id)}/sessions/${encodeURIComponent(session.id)}/step`,
    body,
  );
  if (data.outcome === 'challenge') {
    if (!isSession(data.session) || data.session.id !== session.id || data.session.phase !== 'pending') {
      throw new Error('Invalid login step receipt');
    }
    return { outcome: 'challenge', session: data.session };
  }
  if (data.outcome === 'authorized') {
    if (!isAccount(data.account) || data.account.id !== account.id) throw new Error('Invalid login step receipt');
    return { outcome: 'authorized', account: data.account };
  }
  throw new Error('Invalid login step outcome');
}

export async function cancelSession(
  signal: AbortSignal,
  account: Pick<Account, 'id' | 'revision'>,
  session: Pick<Session, 'id'>,
): Promise<Session> {
  const { session: result } = await call(
    signal,
    `${ACCOUNT_PATH}/${encodeURIComponent(account.id)}/sessions/${encodeURIComponent(session.id)}/cancel`,
    { expected_revision: account.revision },
  );
  if (!isSession(result) || result.id !== session.id || result.phase !== 'cancelled') {
    throw new Error('Invalid session cancellation receipt');
  }
  return result;
}

export async function readCatalogSummary(signal: AbortSignal, catalogId: string): Promise<unknown> {
  const data = await call(signal, `${PRE_ENROLLMENTS_PATH}/${encodeURIComponent(catalogId)}/catalog`);
  return data.catalog;
}

export { UUID };

export type UsageScheduleChange = {
  expected_revision:number; expected_generation:number; expected_policy_revision:number; enabled:boolean; interval_minutes:number;
};
export async function accountUsageSchedule(signal:AbortSignal, account:Pick<Account,'id'|'revision'|'generation'|'usageQuery'>, change?:UsageScheduleChange) {
  const integer=(v:unknown,min:number,max=Number.MAX_SAFE_INTEGER):v is number=>
    typeof v==='number' && Number.isSafeInteger(v) && v>=min && v<=max;
  if (!UUID.test(account.id) || (change && (change.expected_revision!==account.revision ||
      change.expected_generation!==account.generation || !integer(change.expected_policy_revision,0) ||
      !integer(change.interval_minutes,15,720) || typeof change.enabled!=='boolean'))) throw new Error('Invalid schedule request');
  const p=object((await call(signal,ACCOUNT_PATH+'/'+account.id+'/usage-schedule',change,change?'PUT':'GET')).schedule);
  if (!p || p.account_id!==account.id || !integer(p.account_revision,1) || !integer(p.generation,1) ||
      !integer(p.policy_revision,0) || typeof p.enabled!=='boolean' || !integer(p.interval_minutes,15,720) ||
      p.automatic_retries!==0 || typeof p.worker_available!=='boolean' ||
      (p.query_enabled!==undefined && typeof p.query_enabled!=='boolean') ||
      (change?.enabled && p.query_enabled===false) ||
      !(p.next_run_ms===null || integer(p.next_run_ms,1,8640000000000000)) ||
      !(p.last_job_id===null || (typeof p.last_job_id==='string' && UUID.test(p.last_job_id))) ||
      !(p.pause_reason===null || typeof p.pause_reason==='string') ||
      (change && (p.account_revision!==change.expected_revision || p.generation!==change.expected_generation ||
      p.policy_revision<=change.expected_policy_revision || p.enabled!==change.enabled || p.interval_minutes!==change.interval_minutes))) {
    throw new Error('Invalid schedule receipt');
  }
  return {revision:p.policy_revision,enabled:p.enabled,interval:p.interval_minutes,available:p.worker_available,
    queryEnabled:p.query_enabled ?? (account.usageQuery?.interval_seconds !== 0),
    pinned:p.account_revision===account.revision && p.generation===account.generation,next:p.next_run_ms,last:p.last_job_id,paused:p.pause_reason!==null};
}
