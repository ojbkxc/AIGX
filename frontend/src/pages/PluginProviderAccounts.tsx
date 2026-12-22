import PluginIcon from '../components/plugins/PluginIcon';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import PluginDetailLink from '../components/plugins/PluginDetailLink';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import { PluginProviderAccountExplorer } from '../components/plugins/PluginProviderAccountExplorer';
import { Button, Card, Select, SkeletonList } from '../components/ui';
import { authHeaders, handleUnauthorized } from '../api/auth-session';
import { isSourceEvidence, listPluginSourceLocks, sameEvidence, type PluginSourceMatch } from '../api/pluginPreview';
import { CATALOG_STATE_TEXT, readCatalogSummary, type CatalogSummary } from '../api/pluginAccountCatalog';
import { PUBLICATION_BLOCKER_TEXT } from '../api/pluginRouteNetwork';

const PATH = '/api/plugins/provider-accounts';
const PRE_ENROLLMENTS = '/api/plugins/accounts/pre-enrollments';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SLUG = /^[A-Za-z0-9_-]{1,128}$/;

type AccountStatus = 'pending_login' | 'active' | 'disabled' | 'revoked';
type SessionKind = 'login' | 'renewal';
type SessionPhase = 'pending' | 'completed' | 'cancelled' | 'revoked' | 'expired' | 'failed';
type ChallengeKind = 'awaiting_authorization' | 'form' | 'awaiting_callback' | 'sms';

type LoginFieldOption = { value: string; label: string };
type LoginField = {
  name: string; label: string; secret: boolean; required: boolean; options?: LoginFieldOption[];
};
type SmsCountryCode = { value: string; label: string };
type SmsConfig = {
  phone_label: string;
  phone_placeholder: string;
  country_codes: SmsCountryCode[];
  phone_min_length: number;
  phone_max_length: number;
  code_min_length: number;
  code_max_length: number;
  resend_after_seconds: number;
  expires_after_seconds: number;
};
type SmsChallenge = {
  config: SmsConfig;
  phone: string;
  country_code: string;
  sent: boolean;
  expired: boolean;
  retry_after_seconds: number;
  expires_in_seconds: number;
  message: string;
};
type LoginChallenge = {
  kind: ChallengeKind;
  instructions: string;
  fields?: LoginField[];
  poll_after_ms?: number;
  sms?: SmsChallenge;
};
type LoginMethodKind = 'oauth' | 'api' | 'sms' | 'desktop';
type LoginMethodPrompt = {
  key: string;
  label: string;
  placeholder: string;
  secret: boolean;
  optional: boolean;
  default?: string;
  options?: LoginFieldOption[];
};
type LoginMethodInfo = {
  method_index: number;
  kind: LoginMethodKind;
  label: string;
  instructions?: string;
  unavailable_reason?: string;
  prompts?: LoginMethodPrompt[];
  manual_callback?: boolean;
  callback_input?: 'url' | 'code';
  browser_mode?: string;
  sms?: SmsConfig;
};
type Session = {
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
type CredentialStatus = {
  present: boolean;
  version: number | null;
  updated_at_ms: number | null;
  expires_at_ms: number | null;
};
type Dispatch = {
  eligible: boolean;
  reason: string;
  tenant_id: string;
  account_id: string;
  channel_id: string;
  provider: string;
  generation: number;
};
type Account = {
  id: string;
  pre_enroll_account_id?: string | null;
  tenant_id: string;
  channel_id: string;
  provider: string;
  source_lock: PluginSourceMatch;
  revision: number;
  generation: number;
  status: AccountStatus;
  credential: CredentialStatus;
  dispatch: Dispatch;
  login_session: Session | null;
  created_at_ms: number;
  updated_at_ms: number;
};
type Accounts = { kind: 'loading' | 'disabled' | 'error' } | { kind: 'ready'; accounts: Account[]; unsupported: Set<string> };
type PreEnrollment = {
  id: string;
  instance_id: string;
  revision: 1 | 2;
  status: 'pre_enrolled' | 'revoked';
  source_lock: PluginSourceMatch;
  runtime_authorized: false;
};
type CreateState =
  | { kind: 'closed' }
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; locks: PluginSourceMatch[]; channels: { id: string; provider: string }[]; preEnrollments: PreEnrollment[] };

const STATUS_TEXT: Record<AccountStatus, string> = {
  pending_login: '待登录',
  active: '已授权',
  disabled: '已停用',
  revoked: '已撤销',
};
const SESSION_KIND_TEXT: Record<SessionKind, string> = {
  login: '授权登录',
  renewal: '续期',
};
const SESSION_PHASE_TEXT: Record<SessionPhase, string> = {
  pending: '等待处理',
  completed: '已完成',
  cancelled: '已取消',
  revoked: '已撤销',
  expired: '已过期',
  failed: '失败',
};
const DISPATCH_REASON_TEXT: Record<string, string> = {
  eligible: '可参与新派发',
  login_pending: '尚未完成登录，不能参与派发',
  account_disabled: '账号已停用，不参与新派发',
  account_revoked: '账号已撤销，不参与派发',
  credential_missing: '缺少服务端凭据',
  credential_expired: '服务端凭据已过期，需要续期',
  account_not_found: '账号不存在或不属于当前租户',
  generation_stale: '账号代次已变化',
};

type CatalogSummaryState =
  | { kind: 'loading' }
  | { kind: 'ready'; summary: CatalogSummary }
  | { kind: 'missing' }
  | { kind: 'conflict' }
  | { kind: 'disabled' }
  | { kind: 'error' };

function CatalogSummaryBox({ catalogId, state, disabled, onLoad }: {
  catalogId: string;
  state: CatalogSummaryState | undefined;
  disabled: boolean;
  onLoad: (refresh?: boolean) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const summary = state?.kind === 'ready' ? state.summary : null;
  return (
    <div className="plugin-provider-catalog-summary basis-full min-w-0 text-sm">
      {!state && (
        <Button variant="outline" size="sm" disabled={disabled} onClick={() => onLoad(false)}>
          {t('读取模型目录摘要')}
        </Button>
      )}
      {state?.kind === 'loading' && <p>{t('正在读取模型目录摘要…')}</p>}
      {state?.kind === 'missing' && (
        <p role="alert">
          {t('未找到关联的预登记账号或模型目录。')}{' '}
          <Button variant="outline" size="sm" disabled={disabled} onClick={() => onLoad(true)}>{t('重试')}</Button>
        </p>
      )}
      {state?.kind === 'conflict' && (
        <p role="alert">
          {t('预登记账号已撤销或状态已变化，无法读取模型目录。')}{' '}
          <Button variant="outline" size="sm" disabled={disabled} onClick={() => onLoad(true)}>{t('重试')}</Button>
        </p>
      )}
      {state?.kind === 'disabled' && <p>{t('当前部署未启用本地模型目录。')}</p>}
      {state?.kind === 'error' && (
        <p role="alert">
          {t('无法读取模型目录摘要。')}{' '}
          <Button variant="outline" size="sm" disabled={disabled} onClick={() => onLoad(true)}>{t('重试')}</Button>
        </p>
      )}
      {summary && <>
        <dl className="my-1 flex flex-wrap gap-x-4 gap-y-1 text-xs">
          <div><dt className="inline">{t('模型目录状态')}：</dt><dd className="inline">{t(CATALOG_STATE_TEXT[summary.state])}</dd></div>
          <div><dt className="inline">{t('草稿模型')}：</dt><dd className="inline">{summary.modelCount}</dd></div>
          <div><dt className="inline">{t('已审核模型')}：</dt><dd className="inline">{summary.approvedModelCount}</dd></div>
          <div><dt className="inline">{t('公开别名')}：</dt><dd className="inline">{summary.aliasCount}</dd></div>
          <div><dt className="inline">{t('已发布公开模型')}：</dt><dd className="inline">{summary.publishedModelCount}</dd></div>
        </dl>
        {summary.modelCount === 0 && <p>{t('尚未暂存模型草稿。')}</p>}
        {summary.publishedModels.length > 0 && <p>
          {t('已发布公开名：')}
          {summary.publishedModels.map(model => (
            <a className="me-2 underline" key={model.public_model}
              href={`/routing?${new URLSearchParams({ tab: 'plugins', model: model.public_model, fromCatalog: catalogId })}`}>
              {model.public_model}
            </a>
          ))}
        </p>}
        {summary.blockers.length > 0 && <p>
          {t('发布阻塞：')}{summary.blockers.map(reason => t(PUBLICATION_BLOCKER_TEXT[reason])).join('；')}
        </p>}
        <Button variant="outline" size="sm" disabled={disabled} onClick={() => onLoad(true)}>{t('刷新目录摘要')}</Button>
      </>}
    </div>
  );
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number {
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
function boundedText(value: unknown, max: number): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  const chars = textChars(value);
  return chars.length <= max && !hasForbiddenControl(chars);
}

function plainText(value: unknown, max: number): value is string {
  if (typeof value !== 'string' || value.includes('\0')) return false;
  const chars = textChars(value);
  return chars.length <= max && !hasForbiddenControl(chars);
}

function isLoginOptions(value: unknown): value is LoginFieldOption[] {
  if (!Array.isArray(value) || value.length > 64) return false;
  const seen = new Set<string>();
  return value.every(option => {
    const row = object(option);
    if (!row || !boundedText(row.value, 1024) || !boundedText(row.label, 128) || seen.has(row.value)) return false;
    seen.add(row.value);
    return true;
  });
}

function isSmsConfig(value: unknown): value is SmsConfig {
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
  return integer(row.resend_after_seconds, 1, 3600) && integer(row.expires_after_seconds, 30, 900);
}

function isSmsChallenge(value: unknown): value is SmsChallenge {
  const row = object(value);
  return !!row && isSmsConfig(row.config) &&
    plainText(row.phone, 32) && /^\d*$/.test(row.phone) &&
    plainText(row.country_code, 6) && /^\d*$/.test(row.country_code) &&
    typeof row.sent === 'boolean' && typeof row.expired === 'boolean' &&
    integer(row.retry_after_seconds, 0, 3600) && integer(row.expires_in_seconds, 0, 900) &&
    plainText(row.message, 2048);
}

function isChallenge(value: unknown): value is LoginChallenge {
  const row = object(value);
  if (!row || !['awaiting_authorization', 'form', 'awaiting_callback', 'sms'].includes(String(row.kind)) ||
      !boundedText(row.instructions, 1024)) return false;
  const fields = row.fields === undefined ? [] : row.fields;
  if (!Array.isArray(fields) || fields.length > 16) return false;
  if (row.kind === 'form' && fields.length === 0) return false;
  if (row.kind !== 'form' && fields.length !== 0) return false;
  if (row.poll_after_ms !== undefined && !integer(row.poll_after_ms, 0, 60000)) return false;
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

function isLoginMethod(value: unknown): value is LoginMethodInfo {
  const row = object(value);
  if (!row || !integer(row.method_index, 0) ||
      !['oauth', 'api', 'sms', 'desktop'].includes(String(row.kind)) ||
      !boundedText(row.label, 256)) return false;
  if (row.instructions !== undefined && !plainText(row.instructions, 1024)) return false;
  if (row.unavailable_reason !== undefined && !boundedText(row.unavailable_reason, 1024)) return false;
  if (row.manual_callback !== undefined && typeof row.manual_callback !== 'boolean') return false;
  if (row.callback_input !== undefined && !['url', 'code'].includes(String(row.callback_input))) return false;
  if (row.browser_mode !== undefined && !['choice', 'external', 'plugin', 'none'].includes(String(row.browser_mode))) return false;
  if (row.sms !== undefined && !isSmsConfig(row.sms)) return false;
  if (row.kind === 'sms' && row.sms === undefined) return false;
  if (row.kind !== 'sms' && row.sms !== undefined) return false;
  const prompts = row.prompts === undefined ? [] : row.prompts;
  if (!Array.isArray(prompts) || prompts.length > 32) return false;
  const keys = new Set<string>();
  return prompts.every(prompt => {
    const entry = object(prompt);
    if (!entry || typeof entry.key !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(entry.key) ||
        ['__proto__', 'prototype', 'constructor', 'signal'].includes(entry.key) || keys.has(entry.key) ||
        !boundedText(entry.label, 128) || !plainText(entry.placeholder, 128) ||
        typeof entry.secret !== 'boolean' || typeof entry.optional !== 'boolean') return false;
    keys.add(entry.key);
    const options = entry.options === undefined ? [] : entry.options;
    if (!isLoginOptions(options)) return false;
    if (entry.default !== undefined) {
      if (typeof entry.default !== 'string' || entry.secret || entry.default.length > 8192 ||
          entry.default.includes('\0')) return false;
      if (options.length > 0 && !options.some(option => option.value === entry.default)) return false;
    }
    return true;
  });
}

function validSessionEnvelope(value: unknown): boolean {
  const row = object(value);
  return !!row && typeof row.id === 'string' && UUID.test(row.id) &&
    ['login', 'renewal'].includes(String(row.kind)) &&
    ['pending', 'completed', 'cancelled', 'revoked', 'expired', 'failed'].includes(String(row.phase)) &&
    integer(row.expected_revision, 1) && integer(row.expected_generation, 1) &&
    integer(row.created_at_ms) && integer(row.expires_at_ms) &&
    row.expires_at_ms > row.created_at_ms &&
    (row.failure_code === null || (typeof row.failure_code === 'string' && /^[a-z0-9_]{1,64}$/.test(row.failure_code)));
}

function isSession(value: unknown): value is Session {
  return validSessionEnvelope(value) && isChallenge(object(value)?.challenge);
}

function isCredential(value: unknown): value is CredentialStatus {
  const row = object(value);
  if (!row || typeof row.present !== 'boolean') return false;
  if (!row.present) {
    return row.version === null && row.updated_at_ms === null && row.expires_at_ms === null;
  }
  return integer(row.version, 1) && integer(row.updated_at_ms) &&
    (row.expires_at_ms === null || integer(row.expires_at_ms, 1));
}

function isDispatch(value: unknown, accountId: string): value is Dispatch {
  const row = object(value);
  return !!row && typeof row.eligible === 'boolean' &&
    typeof row.reason === 'string' && row.reason.length > 0 && row.reason.length <= 64 &&
    typeof row.tenant_id === 'string' && typeof row.channel_id === 'string' &&
    typeof row.provider === 'string' && row.account_id === accountId &&
    integer(row.generation, 1);
}

function isAccount(value: unknown): value is Account {
  const row = object(value);
  if (!row) return false;
  const { id, tenant_id: tenantId, channel_id: channelId, provider, revision, generation } = row;
  if (typeof id !== 'string' || !UUID.test(id) ||
      typeof tenantId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(tenantId) ||
      typeof channelId !== 'string' || !SLUG.test(channelId) ||
      typeof provider !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(provider) ||
      (row.pre_enroll_account_id != null && (typeof row.pre_enroll_account_id !== 'string' || !UUID.test(row.pre_enroll_account_id))) ||
      !isSourceEvidence(row.source_lock) || !integer(revision, 1) || !integer(generation, 1) ||
      !['pending_login', 'active', 'disabled', 'revoked'].includes(String(row.status)) ||
      !isCredential(row.credential) || !isDispatch(row.dispatch, id) ||
      !integer(row.created_at_ms) || !integer(row.updated_at_ms) ||
      (row.login_session !== null && !isSession(row.login_session))) return false;
  const session = row.login_session as Session | null;
  if (session && (session.expected_revision !== revision || session.expected_generation !== generation)) return false;
  const dispatch = row.dispatch as Dispatch;
  if (dispatch.tenant_id !== tenantId || dispatch.channel_id !== channelId ||
      dispatch.provider !== provider || dispatch.generation !== generation) return false;
  if (dispatch.eligible !== (dispatch.reason === 'eligible')) return false;
  return true;
}

function status(error: unknown): number | undefined {
  const value = object(error)?.status;
  return typeof value === 'number' ? value : undefined;
}

async function request(signal: AbortSignal, path = PATH, body?: object) {
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET',
    body: body && JSON.stringify(body),
    headers: body ? { ...authHeaders(), 'Content-Type': 'application/json' } : authHeaders(),
    signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (response.status === 401) handleUnauthorized();
  if (!response.ok) {
    let blockers: string[] = [];
    try {
      const envelope = object(await response.json());
      if (Array.isArray(envelope?.blockers)) {
        blockers = envelope.blockers.filter((item): item is string => typeof item === 'string').slice(0, 8);
      }
    } catch { /* ignore non-JSON error bodies */ }
    throw Object.assign(new Error('Provider account request failed'), { status: response.status, blockers });
  }
  const envelope = object(await response.json());
  const data = object(envelope?.data);
  if (envelope?.success !== true || !data) throw new Error('Invalid provider account response');
  return data;
}

async function loadPreEnrollments(signal: AbortSignal): Promise<PreEnrollment[]> {
  const { accounts } = await request(signal, PRE_ENROLLMENTS);
  function isPreEnrollment(value: unknown): value is PreEnrollment {
    const row = object(value);
    return !!row && typeof row.id === 'string' && UUID.test(row.id) &&
      typeof row.instance_id === 'string' && UUID.test(row.instance_id) &&
      ((row.status === 'pre_enrolled' && row.revision === 1) || (row.status === 'revoked' && row.revision === 2)) &&
      row.runtime_authorized === false && isSourceEvidence(row.source_lock);
  }
  if (!Array.isArray(accounts) || accounts.length > 128 || !accounts.every(isPreEnrollment) ||
      new Set(accounts.map(row => row.id)).size !== accounts.length ||
      new Set(accounts.map(row => row.instance_id)).size > 1) {
    throw new Error('Invalid model pre-enrollment list');
  }
  return accounts;
}

async function loadChannels(signal: AbortSignal): Promise<{ id: string; provider: string }[]> {
  const response = await fetch('/api/channels?channel_type=plugin', {
    method: 'GET', signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store', headers: authHeaders(),
  });
  if (response.status === 401) handleUnauthorized();
  if (!response.ok) throw Object.assign(new Error('Channel list failed'), { status: response.status });
  const envelope = object(await response.json());
  if (envelope?.success !== true || !Array.isArray(envelope.data) || envelope.data.length > 500) {
    throw new Error('Invalid channel list');
  }
  const channels: { id: string; provider: string }[] = [];
  for (const entry of envelope.data) {
    const row = object(entry);
    if (!row || typeof row.id !== 'string' || typeof row.channel_type !== 'string') continue;
    if (row.channel_type !== 'plugin') continue;
    if (typeof row.plugin_provider !== 'string' || row.plugin_provider.trim() === '') continue;
    if (!SLUG.test(row.id) || !/^[A-Za-z0-9._:-]{1,128}$/.test(row.plugin_provider)) continue;
    channels.push({ id: row.id, provider: row.plugin_provider });
    if (channels.length > 128) break;
  }
  return channels;
}

function ChallengeBox({ session, disabled, onStep, onCallback }: {
  session: Session;
  disabled: boolean;
  onStep: (action: 'submit' | 'poll' | 'sms_send' | 'sms_verify', values: Record<string, string>) => void;
  onCallback: (callbackUrl: string) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [values, setValues] = useState<Record<string, string>>({});
  const [callbackUrl, setCallbackUrl] = useState('');
  const [smsPhone, setSmsPhone] = useState('');
  const [smsCountry, setSmsCountry] = useState('');
  const [smsCode, setSmsCode] = useState('');
  const fields = session.challenge.fields ?? [];
  const fieldSignature = fields.map(field => `${field.name}:${(field.options ?? []).map(option => option.value).join(',')}`).join('|');
  const sms = session.challenge.kind === 'sms' ? session.challenge.sms : undefined;
  const smsSignature = sms ? `${sms.sent}:${sms.phone}:${sms.country_code}:${sms.expired}` : '';
  const smsDefaultPhone = sms?.phone ?? '';
  const smsDefaultCountry = sms?.country_code ?? sms?.config.country_codes[0]?.value ?? '';
  useEffect(() => {
    setValues({});
    setCallbackUrl('');
    setSmsPhone(smsDefaultPhone);
    setSmsCountry(smsDefaultCountry);
    setSmsCode('');
  }, [session.id, session.phase, session.challenge.kind, session.challenge.instructions, fieldSignature, smsSignature, smsDefaultPhone, smsDefaultCountry]);
  const submitValues = () => {
    const payload: Record<string, string> = {};
    for (const field of fields) {
      if (field.options && field.options.length > 0) {
        payload[field.name] = values[field.name] ?? field.options[0].value;
      } else if (values[field.name] !== undefined) {
        payload[field.name] = values[field.name];
      }
    }
    onStep('submit', payload);
  };
  if (session.phase !== 'pending') {
    return (
      <section aria-label={t('登录提示')} className="my-2 grid gap-1">
        <p role="status">{t(SESSION_KIND_TEXT[session.kind])} · {t(SESSION_PHASE_TEXT[session.phase])}</p>
      </section>
    );
  }
  return (
    <section aria-label={t('登录提示')} className="my-2 grid gap-1">
      <p>
        {t(SESSION_KIND_TEXT[session.kind])} · {t(SESSION_PHASE_TEXT[session.phase])}
      </p>
      <p>{t('以下内容为服务端返回的纯文本提示，页面不会执行插件 HTML 或脚本，也不会自动处理挑战。')}</p>
      <p className="whitespace-pre-wrap break-words">{session.challenge.instructions}</p>
      {sms && (
        <div className="grid gap-1">
          <p>{t('以下短信输入只发送到 AIGX 服务端，不会显示在日志或浏览器存储中。')}</p>
          {sms.message !== '' && <p className="whitespace-pre-wrap break-words">{sms.message}</p>}
          {(!sms.sent || sms.expired) ? (
            <div className="grid gap-1">
              {sms.config.country_codes.length > 0 && (
                <label className="grid gap-1">
                  <span>{t('国家/地区区号')}</span>
                  <select
                    className="rounded border px-2 py-1"
                    value={smsCountry}
                    disabled={disabled}
                    onChange={event => setSmsCountry(event.target.value)}
                  >
                    {sms.config.country_codes.map(code => (
                      <option key={code.value} value={code.value}>{code.label}</option>
                    ))}
                  </select>
                </label>
              )}
              <label htmlFor={`plugin-sms-phone-${session.id}`} className="grid gap-1">
                <span>{sms.config.phone_label}</span>
                <input
                  id={`plugin-sms-phone-${session.id}`}
                  className="rounded border px-2 py-1"
                  type="tel"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder={sms.config.phone_placeholder}
                  value={smsPhone}
                  disabled={disabled}
                  onChange={event => setSmsPhone(event.target.value)}
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={disabled || smsPhone.trim() === ''}
                  onClick={() => onStep('sms_send', { phone: smsPhone.trim(), country_code: smsCountry })}
                >
                  {t('发送验证码')}
                </Button>
              </div>
            </div>
          ) : (
            <div className="grid gap-1">
              <p>{`${t('手机号')}: ${sms.phone}`}</p>
              <p>{t('验证码已发送，可在倒计时结束后重试。')} {sms.retry_after_seconds}s</p>
              <label htmlFor={`plugin-sms-code-${session.id}`} className="grid gap-1">
                <span>{t('验证码')}</span>
                <input
                  id={`plugin-sms-code-${session.id}`}
                  className="rounded border px-2 py-1"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={smsCode}
                  disabled={disabled}
                  onChange={event => setSmsCode(event.target.value)}
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={disabled || smsCode.trim() === ''}
                  onClick={() => onStep('sms_verify', { code: smsCode.trim() })}
                >
                  {t('验证登录')}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
      {!sms && fields.length > 0 && <>
        <p>{t('填写插件需要的手动输入；页面只发送到 AIGX 服务端，不会执行插件 HTML 或脚本。')}</p>
        <div className="grid gap-1">
          {fields.map(field => {
            const id = `plugin-challenge-${session.id}-${field.name}`;
            return (
              <label key={field.name} htmlFor={id} className="grid gap-1">
                <span>
                  {field.label} ({field.name}){field.secret ? ` · ${t('敏感输入')}` : ''}
                  {field.required ? ` · ${t('必填')}` : ''}
                </span>
                {field.options && field.options.length > 0 ? (
                  <select
                    id={id}
                    className="rounded border px-2 py-1"
                    value={values[field.name] ?? field.options[0].value}
                    disabled={disabled}
                    onChange={event => setValues(current => ({ ...current, [field.name]: event.target.value }))}
                  >
                    {field.options.map(option => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    id={id}
                    className="rounded border px-2 py-1"
                    type={field.secret ? 'password' : 'text'}
                    autoComplete="off"
                    value={values[field.name] ?? ''}
                    disabled={disabled}
                    onChange={event => setValues(current => ({ ...current, [field.name]: event.target.value }))}
                  />
                )}
              </label>
            );
          })}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={disabled} onClick={submitValues}>
            {t('提交')}
          </Button>
          <Button variant="outline" size="sm" disabled={disabled} onClick={() => onStep('poll', {})}>
            {t('继续检查')}
          </Button>
        </div>
      </>}
      {!sms && session.challenge.kind === 'awaiting_callback' && (
        <div className="grid gap-1">
          <label htmlFor={`plugin-callback-${session.id}`} className="grid gap-1">
            <span>{t('远程部署：登录完成后把地址栏回调地址粘到这里')}</span>
            <input
              id={`plugin-callback-${session.id}`}
              className="rounded border px-2 py-1"
              type="url"
              autoComplete="off"
              value={callbackUrl}
              disabled={disabled}
              onChange={event => setCallbackUrl(event.target.value)}
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={disabled || callbackUrl.trim() === ''}
              onClick={() => onCallback(callbackUrl.trim())}
            >
              {t('提交回调地址')}
            </Button>
          </div>
        </div>
      )}
      {!sms && fields.length === 0 && (
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={disabled} onClick={() => onStep('poll', {})}>
            {t('继续检查')}
          </Button>
        </div>
      )}
    </section>
  );
}

function MethodPicker({ account, disabled, methods, onStart, onImport, onClose }: {
  account: Account;
  disabled: boolean;
  methods: LoginMethodInfo[];
  onStart: (method: LoginMethodInfo, inputs: Record<string, string>) => void;
  onImport: (method: LoginMethodInfo, inputs: Record<string, string>) => void;
  onClose: () => void;
}): JSX.Element | null {
  const { t } = useTranslation();
  const [selectedIndex, setSelectedIndex] = useState(String(methods[0]?.method_index ?? ''));
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const selected = methods.find(method => String(method.method_index) === selectedIndex) ?? methods[0];
  useEffect(() => { setInputs({}); }, [selectedIndex]);
  if (!selected) return null;
  const prompts = selected.prompts ?? [];
  const unavailable = selected.unavailable_reason;
  const collectInputs = () => {
    const payload: Record<string, string> = {};
    for (const prompt of prompts) {
      const value = inputs[prompt.key] ?? prompt.default ?? (prompt.options?.[0]?.value ?? '');
      if (value !== '') payload[prompt.key] = value;
    }
    return payload;
  };
  return (
    <section aria-label={t('选择登录方式')} className="my-2 grid basis-full gap-2 rounded border p-2">
      <Select
        label={t('登录方式')}
        value={selectedIndex}
        disabled={disabled}
        onChange={event => setSelectedIndex(event.target.value)}
      >
        {methods.map(method => (
          <option key={method.method_index} value={String(method.method_index)}>
            {method.label}{method.unavailable_reason ? ` · ${t('登录方式不可用')}` : ''}
          </option>
        ))}
      </Select>
      {selected.instructions && <p className="whitespace-pre-wrap break-words">{selected.instructions}</p>}
      {unavailable && <p role="alert">{unavailable}</p>}
      {prompts.map(prompt => {
        const id = `plugin-method-${account.id}-${selected.method_index}-${prompt.key}`;
        return (
          <label key={prompt.key} htmlFor={id} className="grid gap-1">
            <span>
              {prompt.label}{prompt.optional ? ` · ${t('可选')}` : ''}{prompt.secret ? ` · ${t('敏感输入')}` : ''}
            </span>
            {prompt.options && prompt.options.length > 0 ? (
              <select
                id={id}
                className="rounded border px-2 py-1"
                disabled={disabled}
                value={inputs[prompt.key] ?? prompt.default ?? prompt.options[0].value}
                onChange={event => setInputs(current => ({ ...current, [prompt.key]: event.target.value }))}
              >
                {prompt.options.map(option => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            ) : (
              <input
                id={id}
                className="rounded border px-2 py-1"
                type={prompt.secret ? 'password' : 'text'}
                autoComplete="off"
                placeholder={prompt.placeholder}
                value={inputs[prompt.key] ?? prompt.default ?? ''}
                disabled={disabled}
                onChange={event => setInputs(current => ({ ...current, [prompt.key]: event.target.value }))}
              />
            )}
          </label>
        );
      })}
      <div className="flex flex-wrap gap-2">
        {(selected.kind === 'oauth' || selected.kind === 'sms') && (
          <Button
            variant="outline"
            size="sm"
            disabled={disabled || !!unavailable}
            onClick={() => onStart(selected, collectInputs())}
          >
            {t('开始登录')}
          </Button>
        )}
        {(selected.kind === 'api' || selected.kind === 'desktop') && (
          <Button
            variant="outline"
            size="sm"
            disabled={disabled || !!unavailable}
            onClick={() => onImport(selected, collectInputs())}
          >
            {t('导入凭据')}
          </Button>
        )}
        <Button variant="outline" size="sm" disabled={disabled} onClick={onClose}>
          {t('关闭')}
        </Button>
      </div>
    </section>
  );
}

export default function PluginProviderAccounts(): JSX.Element {
  const { t } = useTranslation();
  const [state, setState] = useState<Accounts>({ kind: 'loading' });
  const [create, setCreate] = useState<CreateState>({ kind: 'closed' });
  const [selectedChannel, setSelectedChannel] = useState('');
  const [selectedLock, setSelectedLock] = useState('');
  const [selectedPreEnrollment, setSelectedPreEnrollment] = useState('');
  const [tenant, setTenant] = useState('');
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [methodsFor, setMethodsFor] = useState<{ accountId: string; revision: number; generation: number; methods: LoginMethodInfo[] } | null>(null);
  const [catalogSummaries, setCatalogSummaries] = useState<Record<string, CatalogSummaryState>>({});
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const controller = useRef<AbortController | null>(null);
  const working = useRef(false);
  const refreshed = useRef(0);
  const createGeneration = useRef(0);
  const catalogInflight = useRef(new Set<string>());

  const loadCatalogSummary = async (catalogId: string, refresh = false) => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || catalogInflight.current.has(catalogId)) return;
    if (!refresh && catalogSummaries[catalogId]?.kind === 'ready') return;
    catalogInflight.current.add(catalogId);
    setCatalogSummaries(previous => ({ ...previous, [catalogId]: { kind: 'loading' } }));
    try {
      const data = await request(signal, `/api/plugins/accounts/pre-enrollments/${encodeURIComponent(catalogId)}/catalog`);
      const summary = readCatalogSummary(data.catalog, catalogId);
      if (!signal.aborted) {
        setCatalogSummaries(previous => ({ ...previous, [catalogId]: { kind: 'ready', summary } }));
      }
    } catch (error) {
      if (signal.aborted) return;
      const code = status(error);
      setCatalogSummaries(previous => ({
        ...previous,
        [catalogId]: code === 404 ? { kind: 'missing' }
          : code === 409 ? { kind: 'conflict' }
            : code === 503 ? { kind: 'disabled' }
              : { kind: 'error' },
      }));
    } finally {
      catalogInflight.current.delete(catalogId);
    }
  };

  const reload = useCallback(async (signal: AbortSignal) => {
    const generation = ++refreshed.current;
    setState({ kind: 'loading' });
    try {
      const data = await request(signal);
      if (!Array.isArray(data.accounts) || data.accounts.length > 128) throw new Error('Invalid account list');
      const unsupported = new Set<string>();
      const accounts = data.accounts.map(raw => {
        const row = object(raw), session = object(row?.login_session), challenge = object(session?.challenge);
        if (!row || typeof row.id !== 'string' || !session || !challenge ||
            typeof challenge.kind !== 'string' || ['awaiting_authorization', 'form', 'awaiting_callback', 'sms'].includes(challenge.kind)) return raw;
        // Never pass unsupported instructions, fields or URLs to the renderer.
        if (!validSessionEnvelope(session) || session.expected_revision !== row.revision || session.expected_generation !== row.generation) return raw;
        unsupported.add(row.id);
        return { ...row, login_session: null };
      });
      if (!Array.isArray(accounts) || accounts.length > 128 || !accounts.every(isAccount) ||
          new Set(accounts.map(row => row.id)).size !== accounts.length) {
        throw new Error('Invalid provider account list');
      }
      if (!signal.aborted && generation === refreshed.current) setState({ kind: 'ready', accounts, unsupported });
    } catch (error) {
      if (!signal.aborted && generation === refreshed.current) {
        setState({ kind: status(error) === 503 ? 'disabled' : 'error' });
      }
    }
  }, []);

  useEffect(() => {
    const active = new AbortController();
    controller.current = active;
    void reload(active.signal);
    return () => { active.abort(); controller.current = null; };
  }, [reload]);

  const loadCreateOptions = async () => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted) return;
    const generation = ++createGeneration.current;
    setSelectedChannel('');
    setSelectedLock('');
    setSelectedPreEnrollment('');
    setCreate({ kind: 'loading' });
    try {
      const [locks, channels, preEnrollments] = await Promise.all([
        listPluginSourceLocks(signal),
        loadChannels(signal),
        loadPreEnrollments(signal),
      ]);
      if (!signal.aborted && generation === createGeneration.current) {
        setCreate({ kind: 'ready', locks, channels, preEnrollments });
      }
    } catch {
      if (!signal.aborted && generation === createGeneration.current) setCreate({ kind: 'error' });
    }
  };

  const mutate = async (action: (signal: AbortSignal) => Promise<void>) => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || working.current) return;
    working.current = true;
    setPending(true);
    setNotice('');
    try { await action(signal); }
    finally {
      working.current = false;
      if (!signal.aborted) setPending(false);
    }
  };

  const describeFailure = (error: unknown, runnerText: string) => {
    const blockers = object(error)?.blockers;
    if (Array.isArray(blockers)) {
      if (blockers.includes('runner_unavailable')) return t(runnerText);
      if (blockers.includes('login_cancelled')) return t('登录已取消，未保存凭据。');
      if (blockers.includes('login_timed_out')) return t('插件登录超时，未保存凭据。');
      if (blockers.includes('plugin_login_failed')) return t('插件授权失败，未保存凭据。');
      if (blockers.includes('login_busy')) return t('该账号已有进行中的插件操作，请稍候。');
    }
    if (status(error) === 409) return t('账号已变化或当前状态不允许此操作，请核对列表后重试。');
    return t('无法确认操作结果，请先核对列表再试。');
  };

  const readyCreate = create.kind === 'ready' ? create : null;
  const boundChannel = readyCreate && selectedChannel !== '' ? readyCreate.channels[Number(selectedChannel)] : undefined;
  const boundLock = readyCreate && selectedLock !== '' ? readyCreate.locks[Number(selectedLock)] : undefined;
  const usedPreEnrollments = new Set(state.kind === 'ready' ? state.accounts.map(account => account.pre_enroll_account_id) : []);
  const eligiblePreEnrollments = readyCreate && boundChannel && boundLock && state.kind === 'ready'
    ? readyCreate.preEnrollments.filter(account => account.status === 'pre_enrolled' &&
      !usedPreEnrollments.has(account.id) && sameEvidence(account.source_lock, boundLock))
    : [];
  const boundPreEnrollment = eligiblePreEnrollments.find(account => account.id === selectedPreEnrollment);

  const bind = () => {
    const channel = boundChannel, lock = boundLock, preEnrollment = boundPreEnrollment;
    if (!channel || !lock || !preEnrollment) return;
    const expectedTenant = tenant.trim() || 'default';
    void mutate(async signal => {
      try {
        const payload: Record<string, unknown> = {
          channel_id: channel.id,
          source_lock: lock,
          pre_enroll_account_id: preEnrollment.id,
          expected_pre_enroll_revision: preEnrollment.revision,
        };
        if (tenant.trim() !== '') payload.tenant_id = expectedTenant;
        const { account } = await request(signal, PATH, payload);
        if (!isAccount(account) || account.status !== 'pending_login' || account.channel_id !== channel.id ||
            account.provider !== channel.provider || account.tenant_id !== expectedTenant ||
            account.pre_enroll_account_id !== preEnrollment.id ||
            account.revision !== 1 || account.generation !== 1 || account.login_session !== null ||
            account.credential.present || account.dispatch.eligible || account.dispatch.reason !== 'login_pending' ||
            !sameEvidence(account.source_lock, lock)) {
          throw new Error('Invalid provider account receipt');
        }
        if (signal.aborted) return;
        setNotice(t('账号已关联模型目录，尚未完成授权登录。'));
        setCreate({ kind: 'closed' });
        setSelectedChannel('');
        setSelectedLock('');
        setSelectedPreEnrollment('');
        await reload(signal);
      } catch (error) {
        if (signal.aborted) return;
        setSelectedPreEnrollment('');
        if (status(error) === 409) {
          setCreate({ kind: 'closed' });
          setNotice(t('模型目录预登记已变化，请重新读取后再选择。'));
        } else if (status(error) === 422) {
          setNotice(t('渠道或来源记录无效，请重新选择。'));
        } else if (status(error) === 400) {
          setNotice(t('输入无效，请核对渠道、来源与租户标识。'));
        } else {
          setNotice(t('无法确认操作结果，请先核对列表再试。'));
        }
        await reload(signal);
      }
    });
  };

  const startLogin = async (
    signal: AbortSignal,
    account: Account,
    options?: { method?: LoginMethodInfo; inputs?: Record<string, string> },
  ) => {
    try {
      const payload: Record<string, unknown> = { expected_revision: account.revision };
      if (options?.method) {
        payload.method_index = options.method.method_index;
        const inputs = Object.fromEntries(
          Object.entries(options.inputs ?? {}).filter(([, value]) => value !== ''),
        );
        if (Object.keys(inputs).length > 0) payload.inputs = inputs;
        if (options.method.browser_mode === 'external') payload.mode = 'external';
      }
      const data = await request(signal, `${PATH}/${encodeURIComponent(account.id)}/login`, payload);
      if (data.outcome === 'challenge') {
        if (!isSession(data.session) || data.session.phase !== 'pending') {
          throw new Error('Invalid login challenge receipt');
        }
        if (!signal.aborted) setNotice(t('已开始授权登录，请按页面提示手动操作。'));
      } else if (data.outcome === 'authorized') {
        if (!isAccount(data.account) || data.account.id !== account.id ||
            data.account.tenant_id !== account.tenant_id) {
          throw new Error('Invalid login completion receipt');
        }
        if (!signal.aborted) setNotice(t('授权登录已完成，服务端凭据已保存。'));
      } else {
        throw new Error('Invalid login outcome');
      }
    } catch (error) {
      if (signal.aborted) return;
      setNotice(describeFailure(error, '运行器尚未就绪，无法开始授权登录。'));
    }
    if (!signal.aborted) {
      setMethodsFor(null);
      await reload(signal);
    }
  };

  const openLogin = (account: Account) => {
    void mutate(async signal => {
      setNotice('');
      setMethodsFor(null);
      let methods: LoginMethodInfo[] | null = null;
      let discoveryError: unknown = null;
      try {
        const data = await request(signal, `${PATH}/${encodeURIComponent(account.id)}/login-methods`);
        if (Array.isArray(data.methods) && data.methods.length > 0 && data.methods.length <= 16 &&
            data.methods.every(isLoginMethod) &&
            new Set(data.methods.map(method => method.method_index)).size === data.methods.length) {
          methods = data.methods;
        }
      } catch (error) { discoveryError = error; /* keep the picker read-only when discovery fails */ }
      if (signal.aborted) return;
      if (!methods) {
        setMethodsFor(null);
        const blockers = object(discoveryError)?.blockers;
        setNotice(Array.isArray(blockers) && blockers.includes('runner_unavailable')
          ? t('运行器尚未就绪，无法开始授权登录。')
          : t('无法确认此账号的登录方式，未开始授权。'));
        return;
      }
      setMethodsFor({ accountId: account.id, revision: account.revision, generation: account.generation, methods });
    });
  };

  const startMethod = (account: Account, method: LoginMethodInfo, inputs: Record<string, string>) => {
    void mutate(async signal => {
      await startLogin(signal, account, { method, inputs });
    });
  };

  const runImport = (account: Account, method: LoginMethodInfo, inputs: Record<string, string>) => {
    void mutate(async signal => {
      try {
        const payload: Record<string, unknown> = { expected_revision: account.revision };
        if (method.kind === 'desktop') {
          payload.source = 'desktop';
        } else {
          payload.source = 'manual';
          payload.method_index = method.method_index;
          if (Object.keys(inputs).length > 0) payload.inputs = inputs;
        }
        const data = await request(signal, `${PATH}/${encodeURIComponent(account.id)}/import`, payload);
        if (data.outcome !== 'authorized' || !isAccount(data.account) || data.account.id !== account.id ||
            data.account.tenant_id !== account.tenant_id) {
          throw new Error('Invalid import receipt');
        }
        if (!signal.aborted) setNotice(t('凭据已导入并保存到服务端。'));
      } catch (error) {
        if (signal.aborted) return;
        setNotice(describeFailure(error, '运行器尚未就绪，无法导入凭据。'));
      }
      if (!signal.aborted) {
        setMethodsFor(null);
        await reload(signal);
      }
    });
  };

  const runAction = (account: Account, action: 'renew' | 'disable' | 'enable') => {
    void mutate(async signal => {
      try {
        const data = await request(signal, `${PATH}/${encodeURIComponent(account.id)}/${action}`, {
          expected_revision: account.revision,
        });
        const result = data.account;
        if (!isAccount(result) || result.id !== account.id || result.tenant_id !== account.tenant_id) {
          throw new Error('Invalid account action receipt');
        }
        if (signal.aborted) return;
        setNotice(t(
          action === 'renew' ? '账号授权已续期，服务端凭据版本已更新。'
            : action === 'disable' ? '账号已停用，新派发资格已取消。'
              : '账号已重新启用。'
        ));
      } catch (error) {
        if (signal.aborted) return;
        setNotice(describeFailure(error, '运行器尚未就绪，无法续期账号授权。'));
      }
      if (!signal.aborted) await reload(signal);
    });
  };

  const runStep = (
    account: Account,
    session: Session,
    action: 'submit' | 'poll' | 'callback' | 'sms_send' | 'sms_verify',
    values: Record<string, string>,
    callbackUrl?: string,
  ) => {
    void mutate(async signal => {
      try {
        const body = action === 'callback'
          ? { expected_revision: account.revision, action, callback_url: callbackUrl }
          : { expected_revision: account.revision, action, form_values: values };
        const data = await request(
          signal,
          `${PATH}/${encodeURIComponent(account.id)}/sessions/${encodeURIComponent(session.id)}/step`,
          body,
        );
        if (data.outcome === 'challenge') {
          if (!isSession(data.session) || data.session.id !== session.id ||
              data.session.phase !== 'pending') {
            throw new Error('Invalid login step receipt');
          }
          if (!signal.aborted) {
            setNotice(t(
              action === 'sms_send' ? '验证码已发送，请查收短信。'
                : action === 'sms_verify' ? '已提交验证码，请按页面提示继续操作。'
                  : '已提交，请按新的纯文本提示继续操作。'
            ));
          }
        } else if (data.outcome === 'authorized') {
          if (!isAccount(data.account) || data.account.id !== account.id ||
              data.account.tenant_id !== account.tenant_id) {
            throw new Error('Invalid login completion receipt');
          }
          if (!signal.aborted) setNotice(t('授权登录已完成，服务端凭据已保存。'));
        } else {
          throw new Error('Invalid login step outcome');
        }
      } catch (error) {
        if (signal.aborted) return;
        setNotice(describeFailure(error, '运行器尚未就绪，无法开始授权登录。'));
      }
      if (!signal.aborted) await reload(signal);
    });
  };

  const cancelSession = (account: Account, session: Session) => {
    void mutate(async signal => {
      try {
        const { session: result } = await request(
          signal,
          `${PATH}/${encodeURIComponent(account.id)}/sessions/${encodeURIComponent(session.id)}/cancel`,
          { expected_revision: account.revision },
        );
        if (!isSession(result) || result.id !== session.id || result.phase !== 'cancelled') {
          throw new Error('Invalid session cancellation receipt');
        }
        if (!signal.aborted) setNotice(t('登录会话已取消。'));
      } catch (error) {
        if (signal.aborted) return;
        setNotice(t('无法取消登录会话，请核对列表后重试。'));
      }
      if (!signal.aborted) await reload(signal);
    });
  };

  const canLinkPrivateCatalog = (account: Account) =>
    state.kind === 'ready' && !state.unsupported.has(account.id) &&
    !account.pre_enroll_account_id && account.status !== 'revoked' && account.login_session?.phase !== 'pending';

  const confirmLinkPrivateCatalog = (account: Account) => {
    if (!canLinkPrivateCatalog(account)) return;
    setConfirm({
      title: t('创建并关联模型目录'),
      message: (
        <>
          <p>{t('为此账号创建新的私有模型目录。保留现有凭据，不会启用插件或发布模型。')}</p>
          <div className="break-all">
            <strong>{account.source_lock.id} · {account.source_lock.version}</strong><br />
            <strong>{account.channel_id} · {account.provider} · {t('租户')} {account.tenant_id}</strong><br />
            <code>SHA-256 · {account.source_lock.archive_sha256}</code><br />
            <code>{account.id}</code>
          </div>
        </>
      ),
      confirmText: t('创建并关联模型目录'),
      onConfirm: () => mutate(async signal => {
        try {
          const { account: result } = await request(signal, `${PATH}/${encodeURIComponent(account.id)}/catalog/link`, {
            expected_revision: account.revision,
          });
          if (!isAccount(result) || result.id !== account.id || result.tenant_id !== account.tenant_id ||
              result.channel_id !== account.channel_id || result.provider !== account.provider ||
              !sameEvidence(result.source_lock, account.source_lock) || !result.pre_enroll_account_id ||
              result.revision <= account.revision || result.generation !== account.generation ||
              result.status !== account.status || result.login_session?.phase === 'pending' ||
              result.credential.present !== account.credential.present ||
              result.credential.version !== account.credential.version ||
              result.credential.updated_at_ms !== account.credential.updated_at_ms ||
              result.credential.expires_at_ms !== account.credential.expires_at_ms) {
            throw new Error('Invalid private catalog link receipt');
          }
          if (!signal.aborted) setNotice(t('已关联新的私有模型目录，未发布模型。'));
        } catch (error) {
          if (signal.aborted) return;
          setNotice(status(error) === 409 || status(error) === 404
            ? t('账号已变化，请核对更新后的列表。')
            : t('无法确认操作结果，请先核对列表再试。'));
        }
        if (!signal.aborted) await reload(signal);
      }),
    });
  };

  const confirmRevoke = (account: Account) => setConfirm({
    title: t('撤销上游账号'),
    message: (
      <>
        <p>{t('撤销后将销毁服务端凭据并立即取消新派发资格，此操作不可恢复；旧的登录或续期结果也不会覆盖撤销状态。')}</p>
        <strong>{account.source_lock.id} · {account.source_lock.version}</strong><br />
        <strong>{account.channel_id} · {account.provider}</strong><br />
        <code>{account.id}</code>
      </>
    ),
    confirmText: t('撤销上游账号'), danger: true,
    onConfirm: () => mutate(async signal => {
      try {
        const { account: result } = await request(signal, `${PATH}/${encodeURIComponent(account.id)}/revoke`, {
          expected_revision: account.revision,
        });
        if (!isAccount(result) || result.id !== account.id || result.status !== 'revoked' ||
            result.credential.present || result.dispatch.eligible) {
          throw new Error('Invalid revocation receipt');
        }
        if (!signal.aborted) setNotice(t('账号已撤销，服务端凭据已销毁。'));
      } catch (error) {
        if (signal.aborted) return;
        setNotice(status(error) === 409 || status(error) === 404
          ? t('账号已变化，请核对更新后的列表。')
          : t('无法确认操作结果，请先核对列表再试。'));
      }
      if (!signal.aborted) await reload(signal);
    }),
  });

  const params = new URLSearchParams(window.location.search);
  const catalog = params.get('catalogAccount');
  const origin = params.get('providerAccount');
  const focused = catalog !== null || origin !== null;
  const accounts = state.kind === 'ready' ? state.accounts : [];
  const matches = !focused ? accounts : accounts.filter(a =>
    catalog !== null && UUID.test(catalog) && params.getAll('catalogAccount').length === 1 &&
    params.getAll('providerAccount').length <= 1 && a.pre_enroll_account_id === catalog &&
    (origin === null || (UUID.test(origin) && a.id === origin)));
  const visible = focused && matches.length !== 1 ? [] : matches;

  return (
    <Card bodyClassName="plugin-accounts-body">
      <h2 className="mb-1 text-base font-semibold">{t('账号')}</h2>
      <p>{t('仅管理员管理的上游供应账号：账号绑定到插件供应渠道，凭据只以加密引用保存在服务端，不会返回浏览器、日志或路由快照。')}</p>
      <div role="status" aria-live="polite">{notice}</div>
      {state.kind === 'loading' && <SkeletonList rows={3} />}
      {state.kind === 'disabled' && <p>{t('当前部署未启用本地账号保管。')}</p>}
      {state.kind === 'error' && <p role="alert">{t('无法读取账号。')}</p>}
      {state.kind !== 'loading' && (
        <Button variant="outline" size="sm" disabled={pending} onClick={() => {
          const signal = controller.current?.signal;
          if (signal) void reload(signal);
        }}>{t('刷新列表')}</Button>
      )}
      {state.kind === 'ready' && <>
        {focused && <p>{t('正在查看指定账号。')} <a href="/channels?tab=provider-accounts">{t('查看所有账号')}</a></p>}
        {visible.length === 0 ? <p>{focused ? t('无法唯一确认关联的账号。') : t('暂无插件上游账号。')}</p> : (
          <PluginProviderAccountExplorer key={JSON.stringify([focused, catalog, origin])} accounts={visible}>
            {account => (
              <li key={account.id} className="flex flex-wrap items-center gap-2 border-b pb-3">
                <PluginIcon pluginId={account.source_lock.id} label={account.provider} size={24} />
                <div className="min-w-0 flex-1 basis-60 break-words">
                  <strong>{account.source_lock.id} · {account.source_lock.version}</strong><br />
                  <span>{account.channel_id} · {account.provider} · {t('租户')} {account.tenant_id}</span><br />
                  <code className="text-xs">{account.id}</code>
                </div>
                <PluginDetailLink lock={account.source_lock} />
                <span className="plugin-state">{t(STATUS_TEXT[account.status])}</span>
                <details className="basis-full">
                  <summary>{t('账号详细信息')}</summary>
                  <dl className="my-2 grid gap-1 break-all">
                    <dt>{t('账号修订号与代次')}</dt>
                    <dd>{account.revision} / {account.generation}</dd>
                    <dt>{t('原包摘要 SHA-256')}</dt>
                    <dd><code>{account.source_lock.archive_sha256}</code></dd>
                    <dt>{t('服务端凭据引用')}</dt>
                    <dd>{account.credential.present
                      ? `${t('凭据已由服务端保管')} · ${t('版本')} ${account.credential.version}`
                      : t('尚未保存服务端凭据')}</dd>
                    <dt>{t('派发资格')}</dt>
                    <dd>{t(DISPATCH_REASON_TEXT[account.dispatch.reason] ?? '未知派发资格')}</dd>
                  </dl>
                </details>
                {account.pre_enroll_account_id
                  ? <>
                      <a href={`/model-manage?tab=review&account=${encodeURIComponent(account.pre_enroll_account_id)}&fromProvider=${encodeURIComponent(account.id)}`}>{t('查看此账号的模型')}</a>
                      <CatalogSummaryBox
                        catalogId={account.pre_enroll_account_id}
                        state={catalogSummaries[account.pre_enroll_account_id]}
                        disabled={pending}
                        onLoad={refresh => void loadCatalogSummary(account.pre_enroll_account_id!, refresh)}
                      />
                    </>
                  : <span>{t('未关联模型目录')}</span>}
                {canLinkPrivateCatalog(account) && (
                  <Button variant="outline" size="sm" disabled={pending} onClick={() => confirmLinkPrivateCatalog(account)}>
                    {t('创建并关联模型目录')}
                  </Button>
                )}
                {state.unsupported.has(account.id) && <p role="status">{t('当前页面不支持此登录方式。其他账号不受影响。')}</p>}
                {!state.unsupported.has(account.id) && account.login_session && (
                  <ChallengeBox
                    key={`${account.id}:${account.login_session.id}:${account.login_session.challenge.kind}:${account.login_session.challenge.instructions}`}
                    session={account.login_session}
                    disabled={pending}
                    onStep={(action, values) => {
                      if (account.login_session) runStep(account, account.login_session, action, values);
                    }}
                    onCallback={callbackUrl => {
                      if (account.login_session) runStep(account, account.login_session, 'callback', {}, callbackUrl);
                    }}
                  />
                )}
                {methodsFor?.accountId === account.id && methodsFor.revision === account.revision &&
                    methodsFor.generation === account.generation && account.status !== 'revoked' && (
                  <MethodPicker
                    account={account}
                    disabled={pending}
                    methods={methodsFor.methods}
                    onStart={(method, inputs) => startMethod(account, method, inputs)}
                    onImport={(method, inputs) => runImport(account, method, inputs)}
                    onClose={() => setMethodsFor(null)}
                  />
                )}
                {!state.unsupported.has(account.id) && account.status !== 'revoked' && <>
                  <Button variant="outline" size="sm" disabled={pending} onClick={() => openLogin(account)}>
                    {t('授权登录')}
                  </Button>
                  {account.status === 'active' && (
                    <Button variant="outline" size="sm" disabled={pending} onClick={() => runAction(account, 'renew')}>
                      {t('续期')}
                    </Button>
                  )}
                  {account.status === 'active' && (
                    <Button variant="outline" size="sm" disabled={pending} onClick={() => runAction(account, 'disable')}>
                      {t('停用')}
                    </Button>
                  )}
                  {account.status === 'disabled' && (
                    <Button variant="outline" size="sm" disabled={pending} onClick={() => runAction(account, 'enable')}>
                      {t('启用')}
                    </Button>
                  )}
                  {account.login_session?.phase === 'pending' && (
                    <Button variant="outline" size="sm" disabled={pending} onClick={() => { if (account.login_session) cancelSession(account, account.login_session); }}>
                      {t('取消登录')}
                    </Button>
                  )}
                  <Button variant="outline" size="sm" disabled={pending} onClick={() => confirmRevoke(account)}>
                    {t('撤销上游账号')}
                  </Button>
                </>}
              </li>
            )}
          </PluginProviderAccountExplorer>
        )}
        {create.kind === 'closed' && (
          <Button variant="outline" size="sm" disabled={pending} onClick={() => void loadCreateOptions()}>
            {t('绑定供应渠道')}
          </Button>
        )}
        {create.kind === 'loading' && <SkeletonList rows={1} />}
        {create.kind === 'error' && <>
          <p role="alert">{t('无法读取可绑定的渠道、来源或模型目录预登记。')}</p>
          <Button variant="outline" size="sm" disabled={pending} onClick={() => void loadCreateOptions()}>
            {t('重新读取')}
          </Button>
        </>}
        {readyCreate && (
          <section aria-label={t('绑定供应渠道')} className="mt-3 flex flex-wrap items-end gap-2">
            <Select label={t('插件供应渠道')} value={selectedChannel} disabled={pending}
              onChange={event => { setSelectedChannel(event.target.value); setSelectedPreEnrollment(''); }}>
              <option value="">{t('选择插件供应渠道')}</option>
              {readyCreate.channels.map((channel, index) => (
                <option key={channel.id} value={String(index)}>{channel.id} · {channel.provider}</option>
              ))}
            </Select>
            <Select label={t('已记录的原包来源')} value={selectedLock} disabled={pending}
              onChange={event => { setSelectedLock(event.target.value); setSelectedPreEnrollment(''); }}>
              <option value="">{t('选择已记录的来源')}</option>
              {readyCreate.locks.map((lock, index) => (
                <option key={`${lock.id}:${lock.version}:${lock.target}:${lock.catalog_sha256}:${lock.archive_sha256}`} value={String(index)}>
                  {lock.id} · {lock.version} · {lock.archive_sha256.slice(0, 12)}
                </option>
              ))}
            </Select>
            <Select label={t('模型目录预登记')} value={selectedPreEnrollment}
              disabled={pending || !eligiblePreEnrollments.length}
              onChange={event => setSelectedPreEnrollment(event.target.value)}>
              <option value="">{t('选择要关联的预登记')}</option>
              {eligiblePreEnrollments.map(account => (
                <option key={account.id} value={account.id}>{account.id} · {account.source_lock.id} · {account.source_lock.version}</option>
              ))}
            </Select>
            {boundChannel && boundLock && state.kind === 'ready' && !eligiblePreEnrollments.length && (
              <p className="basis-full" role="status">
                {t('没有未关联且与选定原包完全匹配的预登记。')}{' '}
                <a href="/model-manage?tab=review">{t('前往模型审核')}</a>
              </p>
            )}
            <label className="grid gap-1">
              <span>{t('租户标识（可选）')}</span>
              <input
                className="rounded border px-2 py-1"
                value={tenant}
                maxLength={64}
                disabled={pending}
                onChange={event => { setTenant(event.target.value); setSelectedPreEnrollment(''); }}
                placeholder="default"
              />
            </label>
            <Button size="sm" loading={pending} disabled={!boundChannel || !boundLock || !boundPreEnrollment} onClick={bind}>
              {t('保存绑定')}
            </Button>
          </section>
        )}
      </>}
      <ConfirmDialog state={confirm} onClose={() => setConfirm(null)} />
    </Card>
  );
}
