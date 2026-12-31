/**
 * 插件上游账号（供应渠道「账号」页）—— 类型与运行期校验。
 *
 * 数据契约与 `pages/PluginProviderAccounts.tsx` 完全一致（同一后端
 * `/api/plugins/provider-accounts*`）：凭据只以加密引用保存在服务端，浏览器永远
 * 拿不到 token 明文，因此「凭据尾号」一栏只展示服务端凭据版本与更新时间，不存在
 * tokenTail 之类的字段。
 */
import { isSourceEvidence, type PluginSourceMatch } from '../../api/pluginPreview';
import type { AccountLimiterRule, AccountProxyConfig, AccountUsageQueryConfig } from './configTypes';

export type AccountStatus = 'pending_login' | 'active' | 'disabled' | 'revoked';
export type SessionKind = 'login' | 'renewal';
export type SessionPhase = 'pending' | 'completed' | 'cancelled' | 'revoked' | 'expired' | 'failed';
export type ChallengeKind = 'awaiting_authorization' | 'form' | 'awaiting_callback' | 'sms' | 'qr' | 'managed';

export type LoginFieldOption = { value: string; label: string };
export type LoginField = {
  name: string; label: string; secret: boolean; required: boolean; options?: LoginFieldOption[];
};
export type LoginFileSpec = {
  field: string;
  accept: string;
  max_bytes: number;
  binary: boolean;
};
export type LoginQrChallenge = {
  text?: string;
  image_data_url?: string;
  svg?: string;
  url?: string;
  hint?: string;
};
export type LoginCaptchaChallenge = {
  type: 'geetest' | 'alicom4' | 'aliyun' | 'external';
  config: Record<string, unknown>;
};
export type LoginManagedStep = {
  state: 'preparing' | 'ready' | 'processing' | 'saving' | 'saved' | 'unconfirmed';
  remaining_ms?: number;
  message?: string;
  can_save?: boolean;
};
export type LoginDiagnostic = {
  stage?: string;
  status?: number;
  code?: string;
  summary?: string;
  detail?: string;
};
export type SmsCountryCode = { value: string; label: string };
export type SmsConfig = {
  phone_label: string;
  phone_placeholder: string;
  country_codes: SmsCountryCode[];
  phone_min_length: number;
  phone_max_length: number;
  code_min_length: number;
  code_max_length: number;
  resend_after_seconds: number;
  expires_after_seconds: number;
  challenge?: LoginCaptchaChallenge;
};
export type SmsChallenge = {
  config: SmsConfig;
  phone: string;
  country_code: string;
  sent: boolean;
  expired: boolean;
  retry_after_seconds: number;
  expires_in_seconds: number;
  message: string;
  challenge?: LoginCaptchaChallenge;
};
export type LoginChallenge = {
  kind: ChallengeKind;
  instructions: string;
  fields?: LoginField[];
  poll_after_ms?: number;
  sms?: SmsChallenge;
  auth_url?: string;
  user_code?: string;
  callback_input?: 'url' | 'code';
  qr?: LoginQrChallenge;
  captcha?: LoginCaptchaChallenge;
  managed?: LoginManagedStep;
  retryable?: boolean;
  hint?: string;
  next_url?: string;
};
export type LoginMethodKind = 'oauth' | 'api' | 'sms' | 'desktop';
/** 挑战表单 / 登录方式提示的键值输入（纯文本，永不写入浏览器存储）。 */
export type LoginPromptValues = Record<string, string>;
export type LoginMethodPrompt = {
  when?: { key: string; op: 'eq' | 'neq'; value: string };
  key: string;
  label: string;
  placeholder: string;
  secret: boolean;
  optional: boolean;
  default?: string;
  options?: LoginFieldOption[];
};
export type LoginMethodInfo = {
  method_index: number;
  kind: LoginMethodKind;
  label: string;
  instructions?: string;
  unavailable_reason?: string;
  prompts?: LoginMethodPrompt[];
  dynamic_prompts?: boolean;
  file?: LoginFileSpec;
  local_only?: boolean;
  embedded_only?: boolean;
  desktop_only?: boolean;
  manual_callback?: boolean;
  callback_input?: 'url' | 'code';
  browser_mode?: string;
  sms?: SmsConfig;
};
export type Session = {
  id: string;
  kind: SessionKind;
  phase: SessionPhase;
  expected_revision: number;
  expected_generation: number;
  created_at_ms: number;
  expires_at_ms: number;
  challenge: LoginChallenge;
  failure_code: string | null;
};
export type CredentialStatus = {
  present: boolean;
  version: number | null;
  updated_at_ms: number | null;
  expires_at_ms: number | null;
};
export type Dispatch = {
  eligible: boolean;
  reason: string;
  tenant_id: string;
  account_id: string;
  channel_id?: string;
  provider: string;
  generation: number;
};
/** Only allowlisted display data from the currently saved plugin profile. */
export type AccountDisplayProfile = { name?: string; nickname?: string; email?: string };
export type Account = {
  id: string;
  pre_enroll_account_id?: string | null;
  /** 管理员备注名（后端仅在设置过时返回该字段）。 */
  label?: string | null;
  /** 管理员自定义分组（后端仅在设置过时返回该字段）。 */
  group?: string | null;
  tenant_id: string;
  /** Legacy channel binding (removed once accounts bind installed plugins). */
  channel_id?: string;
  provider: string;
  source_lock: PluginSourceMatch;
  revision: number;
  generation: number;
  status: AccountStatus;
  credential: CredentialStatus;
  dispatch: Dispatch;
  login_session: Session | null;
  /** Current-generation terminal evidence only; never overrides dispatch eligibility. */
  latest_auth_session_failure?: SessionKind;
  created_at_ms: number;
  updated_at_ms: number;
  /** 路由塑形配置（PATCH /:id 持久化；后端仅返回设置过的字段）。 */
  proxy?: AccountProxyConfig | null;
  maxConcurrent?: number | null;
  maxRpm?: number | null;
  rpmWaitSeconds?: number | null;
  userAgent?: string | null;
  usageQuery?: AccountUsageQueryConfig | null;
  priority?: number | null;
  limiters?: AccountLimiterRule[] | null;
  /** 原生规则可含多条件和模型范围，不能从 limiters 摘要还原。 */
  limiterGroups?: Record<string, unknown>[];
  /** Derived by the API adapter from a matching account/tenant/provider/revision/generation receipt. */
  display_profile?: AccountDisplayProfile;
  /** 账号身份信息（后端若提供则用于身份列/详情展示）。 */
  identity?: string | null;
  email?: string | null;
};
export type BatchActionKind = 'enable' | 'disable' | 'revoke' | 'remove';
export type BatchItemOutcome = {
  id: string;
  ok: boolean;
  account?: Account;
  error?: string;
};
export type PreEnrollment = {
  id: string;
  instance_id: string;
  revision: 1 | 2;
  status: 'pre_enrolled' | 'revoked';
  source_lock: PluginSourceMatch;
  runtime_authorized: false;
};
/** 添加账号第 1 步的可选提供商：来自插件页已安装的 provider 插件（不是供应渠道）。 */
export type ProviderOption = {
  provider: string;
  label?: string;
  version?: string;
  /** 插件家族（agent / web / provider），用于 A2A 式分段筛选。 */
  family?: string;
  runtimeAuthorized?: boolean;
  sourceLocks: PluginSourceMatch[];
  preEnrollments: PreEnrollment[];
};

export const ACCOUNT_PATH = '/api/plugins/provider-accounts';
export const PRE_ENROLLMENTS_PATH = '/api/plugins/accounts/pre-enrollments';
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const SLUG = /^[A-Za-z0-9_-]{1,128}$/;
export const PROVIDER_ID = /^[A-Za-z0-9._:-]{1,128}$/;
export const SUPPORTED_CHALLENGE_KINDS: ChallengeKind[] = ['awaiting_authorization', 'form', 'awaiting_callback', 'sms', 'qr', 'managed'];

export function isCaptchaChallenge(value: unknown): value is LoginCaptchaChallenge {
  const row = object(value);
  if (!row || !['geetest', 'alicom4', 'aliyun', 'external'].includes(String(row.type))) return false;
  if (row.config !== undefined && !object(row.config)) return false;
  return true;
}

export function isQrChallenge(value: unknown): value is LoginQrChallenge {
  const row = object(value);
  if (!row) return false;
  const hasAny = typeof row.text === 'string' || typeof row.image_data_url === 'string' ||
    typeof row.svg === 'string' || typeof row.url === 'string';
  if (!hasAny) return false;
  if (row.image_data_url !== undefined && (typeof row.image_data_url !== 'string' ||
      !/^data:image\/(png|jpeg|webp);base64,/.test(row.image_data_url))) return false;
  if (row.svg !== undefined && (typeof row.svg !== 'string' || !row.svg.startsWith('<svg'))) return false;
  if (row.url !== undefined && (typeof row.url !== 'string' || !row.url.startsWith('https://'))) return false;
  return true;
}

export function isManagedStep(value: unknown): value is LoginManagedStep {
  const row = object(value);
  if (!row || !['preparing', 'ready', 'processing', 'saving', 'saved', 'unconfirmed'].includes(String(row.state))) return false;
  if (row.remaining_ms !== undefined && !integer(row.remaining_ms)) return false;
  if (row.message !== undefined && !plainText(row.message, 512)) return false;
  if (row.can_save !== undefined && typeof row.can_save !== 'boolean') return false;
  return true;
}

export function isLoginFileSpec(value: unknown): value is LoginFileSpec {
  const row = object(value);
  if (!row || typeof row.field !== 'string' || !row.field || typeof row.accept !== 'string' || !row.accept.trim()) return false;
  if (!integer(row.max_bytes, 1, 16 * 1024 * 1024) || typeof row.binary !== 'boolean') return false;
  return true;
}

export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function textChars(value: string): string[] {
  return Array.from(value);
}

function hasForbiddenControl(chars: string[]): boolean {
  return chars.some(ch => {
    const n = ch.charCodeAt(0);
    return (n < 32 && ch !== '\n' && ch !== '\t') || (n >= 127 && n <= 159);
  });
}

// Backend length limits are Unicode scalar counts, not UTF-16 code units.
export function boundedText(value: unknown, max: number): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  const chars = textChars(value);
  return chars.length <= max && !hasForbiddenControl(chars);
}

export function plainText(value: unknown, max: number): value is string {
  if (typeof value !== 'string' || value.includes('\0')) return false;
  const chars = textChars(value);
  return chars.length <= max && !hasForbiddenControl(chars);
}

export function isLoginOptions(value: unknown): value is LoginFieldOption[] {
  if (!Array.isArray(value) || value.length > 64) return false;
  const seen = new Set<string>();
  return value.every(option => {
    const row = object(option);
    if (!row || !boundedText(row.value, 1024) || !boundedText(row.label, 128) || seen.has(row.value)) return false;
    seen.add(row.value);
    return true;
  });
}

export function isSmsConfig(value: unknown): value is SmsConfig {
  const row = object(value);
  if (!row || !boundedText(row.phone_label, 256) || !plainText(row.phone_placeholder, 256)) return false;
  if (!Array.isArray(row.country_codes) || row.country_codes.length > 32) return false;
  const seen = new Set<string>();
  if (!row.country_codes.every(code => {
    const entry = object(code);
    if (!entry || typeof entry.value !== 'string' || !/^\d{1,6}$/.test(entry.value) ||
        !boundedText(entry.label, 128) || seen.has(entry.value)) return false;
    seen.add(entry.value);
    return true;
  })) return false;
  if (!integer(row.phone_min_length, 1, 32) || !integer(row.phone_max_length, 1, 32) ||
      row.phone_max_length < row.phone_min_length) return false;
  if (!integer(row.code_min_length, 1, 16) || !integer(row.code_max_length, 1, 16) ||
      row.code_max_length < row.code_min_length) return false;
  if (row.challenge !== undefined && !isCaptchaChallenge(row.challenge)) return false;
  return integer(row.resend_after_seconds, 1, 3600) && integer(row.expires_after_seconds, 30, 900);
}

export function isSmsChallenge(value: unknown): value is SmsChallenge {
  const row = object(value);
  return !!row && isSmsConfig(row.config) &&
    plainText(row.phone, 32) && /^\d*$/.test(row.phone) &&
    plainText(row.country_code, 6) && /^\d*$/.test(row.country_code) &&
    typeof row.sent === 'boolean' && typeof row.expired === 'boolean' &&
    integer(row.retry_after_seconds, 0, 3600) && integer(row.expires_in_seconds, 0, 900) &&
    plainText(row.message, 2048) &&
    (row.challenge === undefined || isCaptchaChallenge(row.challenge));
}

export function isChallenge(value: unknown): value is LoginChallenge {
  const row = object(value);
  if (!row || !SUPPORTED_CHALLENGE_KINDS.includes(String(row.kind) as ChallengeKind) ||
      !boundedText(row.instructions, 1024)) return false;
  const fields = row.fields === undefined ? [] : row.fields;
  if (!Array.isArray(fields) || fields.length > 16) return false;
  if (row.captcha !== undefined && !isCaptchaChallenge(row.captcha)) return false;
  if (row.qr !== undefined && !isQrChallenge(row.qr)) return false;
  if (row.managed !== undefined && !isManagedStep(row.managed)) return false;
  if (row.kind === 'form' && fields.length === 0 && !row.captcha) return false;
  if (row.kind !== 'form' && fields.length !== 0) return false;
  if (row.poll_after_ms !== undefined && !integer(row.poll_after_ms, 0, 60000)) return false;
  if (row.callback_input !== undefined && !['url', 'code'].includes(String(row.callback_input))) return false;
  if (row.auth_url !== undefined && (typeof row.auth_url !== 'string' || row.auth_url.length > 2048)) return false;
  if (row.next_url !== undefined && (typeof row.next_url !== 'string' || row.next_url.length > 2048)) return false;
  if (row.user_code !== undefined && !boundedText(row.user_code, 128)) return false;
  if (row.retryable !== undefined && typeof row.retryable !== 'boolean') return false;
  if (row.hint !== undefined && !plainText(row.hint, 1024)) return false;
  if (row.kind === 'sms') {
    if (!isSmsChallenge(row.sms)) return false;
  } else if (row.sms !== undefined) return false;
  const names = new Set<string>();
  return fields.every(field => {
    const entry = object(field);
    // A2A v3.7.4 login interaction field key: [A-Za-z0-9_-]{1,64}; reject prototype-pollution keys.
    if (!entry || typeof entry.name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(entry.name) ||
        entry.name === '__proto__' || entry.name === 'constructor' || entry.name === 'prototype' ||
        !boundedText(entry.label, 128) || typeof entry.secret !== 'boolean' ||
        typeof entry.required !== 'boolean' || names.has(entry.name)) return false;
    if (entry.options !== undefined && !isLoginOptions(entry.options)) return false;
    names.add(entry.name);
    return true;
  });
}

export function isLoginMethod(value: unknown): value is LoginMethodInfo {
  const row = object(value);
  if (!row || !integer(row.method_index, 0) ||
      !['oauth', 'api', 'sms', 'desktop'].includes(String(row.kind)) ||
      !boundedText(row.label, 256)) return false;
  if (row.instructions !== undefined && !plainText(row.instructions, 1024)) return false;
  if (row.unavailable_reason !== undefined && !boundedText(row.unavailable_reason, 1024)) return false;
  if (row.manual_callback !== undefined && typeof row.manual_callback !== 'boolean') return false;
  if (row.dynamic_prompts !== undefined && typeof row.dynamic_prompts !== 'boolean') return false;
  if (row.local_only !== undefined && typeof row.local_only !== 'boolean') return false;
  if (row.embedded_only !== undefined && typeof row.embedded_only !== 'boolean') return false;
  if (row.desktop_only !== undefined && typeof row.desktop_only !== 'boolean') return false;
  if (row.file !== undefined && !isLoginFileSpec(row.file)) return false;
  if (row.callback_input !== undefined && !['url', 'code'].includes(String(row.callback_input))) return false;
  if (row.browser_mode !== undefined && !['choice', 'external', 'plugin', 'none'].includes(String(row.browser_mode))) return false;
  if (row.sms !== undefined && !isSmsConfig(row.sms)) return false;
  if (row.kind === 'sms' && row.sms === undefined) return false;
  if (row.kind !== 'sms' && row.sms !== undefined) return false;
  const prompts = row.prompts === undefined ? [] : row.prompts;
  if (!Array.isArray(prompts) || prompts.length > 32) return false;
  const keys = new Set<string>();
  const selectors = new Map<string, Set<string>>();
  return prompts.every(prompt => {
    const entry = object(prompt);
    if (!entry || typeof entry.key !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(entry.key) ||
        ['__proto__', 'prototype', 'constructor', 'signal'].includes(entry.key) || keys.has(entry.key) ||
        !boundedText(entry.label, 128) || !plainText(entry.placeholder, 128) ||
        typeof entry.secret !== 'boolean' || typeof entry.optional !== 'boolean') return false;
    keys.add(entry.key);
    const options = entry.options === undefined ? [] : entry.options;
    if (!isLoginOptions(options)) return false;
    if (entry.when !== undefined) {
      const when = object(entry.when);
      if (!when || Object.keys(when).length !== 3 || typeof when.key !== 'string' ||
          !['eq', 'neq'].includes(String(when.op)) || typeof when.value !== 'string' || !selectors.get(when.key)?.has(when.value)) return false;
    } else if (!entry.secret && options.length) {
      selectors.set(entry.key, new Set(options.map(option => option.value)));
    }
    if (entry.default !== undefined) {
      if (typeof entry.default !== 'string' || entry.secret || entry.default.length > 8192 ||
          entry.default.includes('\0')) return false;
      if (options.length > 0 && !options.some(option => option.value === entry.default)) return false;
    }
    return true;
  });
}

export function validSessionEnvelope(value: unknown): boolean {
  const row = object(value);
  return !!row && typeof row.id === 'string' && UUID.test(row.id) &&
    ['login', 'renewal'].includes(String(row.kind)) &&
    ['pending', 'completed', 'cancelled', 'revoked', 'expired', 'failed'].includes(String(row.phase)) &&
    integer(row.expected_revision, 1) && integer(row.expected_generation, 1) &&
    integer(row.created_at_ms) && integer(row.expires_at_ms) &&
    row.expires_at_ms > row.created_at_ms &&
    (row.failure_code === null || (typeof row.failure_code === 'string' && /^[a-z0-9_]{1,64}$/.test(row.failure_code)));
}

export function isSession(value: unknown): value is Session {
  return validSessionEnvelope(value) && isChallenge(object(value)?.challenge);
}

export function isCredential(value: unknown): value is CredentialStatus {
  const row = object(value);
  if (!row || typeof row.present !== 'boolean') return false;
  if (!row.present) {
    return row.version === null && row.updated_at_ms === null && row.expires_at_ms === null;
  }
  return integer(row.version, 1) && integer(row.updated_at_ms) &&
    (row.expires_at_ms === null || integer(row.expires_at_ms, 1));
}

export function isDispatch(value: unknown, accountId: string): value is Dispatch {
  const row = object(value);
  return !!row && typeof row.eligible === 'boolean' &&
    typeof row.reason === 'string' && row.reason.length > 0 && row.reason.length <= 64 &&
    typeof row.tenant_id === 'string' && (row.channel_id === undefined || typeof row.channel_id === 'string') &&
    typeof row.provider === 'string' && row.account_id === accountId &&
    integer(row.generation, 1);
}

// Label charset rule shared by the validator (kept out of a regex literal so
// lint's no-control-regex guard stays quiet).
function hasControlChars(value: string): boolean {
  return Array.from(value).some(ch => {
    const code = ch.charCodeAt(0);
    return (code < 32 && ch !== '	') || (code >= 127 && code <= 159);
  });
}

export function isAccountLabel(value: string): boolean {
  return value.length > 0 && value.length <= 64 && !hasControlChars(value);
}

export function isAccount(value: unknown): value is Account {
  const row = object(value);
  if (!row) return false;
  const { id, tenant_id: tenantId, channel_id: channelId, provider, revision, generation } = row;
  if (typeof id !== 'string' || !UUID.test(id) ||
      typeof tenantId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(tenantId) ||
      (channelId !== undefined && (typeof channelId !== 'string' || !SLUG.test(channelId))) ||
      typeof provider !== 'string' || !PROVIDER_ID.test(provider) ||
      (row.pre_enroll_account_id != null && (typeof row.pre_enroll_account_id !== 'string' || !UUID.test(row.pre_enroll_account_id))) ||
      (row.label != null && (typeof row.label !== 'string' || !isAccountLabel(row.label))) ||
      (row.group != null && (typeof row.group !== 'string' || !isAccountLabel(row.group))) ||
      !isSourceEvidence(row.source_lock) || !integer(revision, 1) || !integer(generation, 1) ||
      !['pending_login', 'active', 'disabled', 'revoked'].includes(String(row.status)) ||
      (row.latest_auth_session_failure !== undefined && row.latest_auth_session_failure !== 'login' && row.latest_auth_session_failure !== 'renewal') ||
      !isCredential(row.credential) || !isDispatch(row.dispatch, id) ||
      !integer(row.created_at_ms) || !integer(row.updated_at_ms) ||
      (row.login_session !== null && !isSession(row.login_session))) return false;
  const session = row.login_session as Session | null;
  if (session && (session.expected_revision !== revision || session.expected_generation !== generation)) return false;
  const dispatch = row.dispatch as Dispatch;
  if (dispatch.tenant_id !== tenantId || dispatch.provider !== provider ||
      dispatch.generation !== generation ||
      (channelId !== undefined && dispatch.channel_id !== channelId)) return false;
  if (dispatch.eligible !== (dispatch.reason === 'eligible')) return false;
  return true;
}

export function isPreEnrollment(value: unknown): value is PreEnrollment {
  const row = object(value);
  return !!row && typeof row.id === 'string' && UUID.test(row.id) &&
    typeof row.instance_id === 'string' && UUID.test(row.instance_id) &&
    ((row.status === 'pre_enrolled' && row.revision === 1) || (row.status === 'revoked' && row.revision === 2)) &&
    row.runtime_authorized === false && isSourceEvidence(row.source_lock);
}

/**
 * 宽松版账号校验：登录会话里出现本页不支持的挑战类型时，只把会话摘掉
 * （返回 `unsupported`），不让整条账号记录被判为无效。其余字段仍严格校验。
 */
export function readAccountList(raw: unknown): { accounts: Account[]; unsupported: Set<string> } {
  if (!Array.isArray(raw) || raw.length > 128) throw new Error('Invalid account list');
  const unsupported = new Set<string>();
  const accounts = raw.map(entry => {
    const row = object(entry);
    const session = object(row?.login_session);
    const challenge = object(session?.challenge);
    if (!row || typeof row.id !== 'string' || !session || !challenge ||
        typeof challenge.kind !== 'string' || SUPPORTED_CHALLENGE_KINDS.includes(challenge.kind as ChallengeKind)) return entry;
    if (!validSessionEnvelope(session) || session.expected_revision !== row.revision ||
        session.expected_generation !== row.generation) return entry;
    // Never pass unsupported instructions, fields or URLs to the renderer.
    unsupported.add(row.id);
    return { ...row, login_session: null };
  });
  if (!accounts.every(isAccount) || new Set(accounts.map(row => (row as Account).id)).size !== accounts.length) {
    throw new Error('Invalid provider account list');
  }
  return { accounts: accounts as Account[], unsupported };
}
