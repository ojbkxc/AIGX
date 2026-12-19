import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import { Button, Card, Select, SkeletonList } from '../components/ui';
import { authHeaders, handleUnauthorized } from '../api/auth-session';
import { isSourceEvidence, listPluginSourceLocks, sameEvidence, type PluginSourceMatch } from '../api/pluginPreview';

const PATH = '/api/plugins/provider-accounts';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SLUG = /^[A-Za-z0-9_-]{1,128}$/;

type AccountStatus = 'pending_login' | 'active' | 'disabled' | 'revoked';
type SessionKind = 'login' | 'renewal';
type SessionPhase = 'pending' | 'completed' | 'cancelled' | 'revoked' | 'expired' | 'failed';
type ChallengeKind = 'awaiting_authorization' | 'form' | 'awaiting_callback';

type LoginField = { name: string; label: string; secret: boolean; required: boolean };
type LoginChallenge = {
  kind: ChallengeKind;
  instructions: string;
  fields?: LoginField[];
  poll_after_ms?: number;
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
type CreateState =
  | { kind: 'closed' }
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; locks: PluginSourceMatch[]; channels: { id: string; provider: string }[] };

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

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function boundedText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max &&
    !Array.from(value).some(ch => {
      const n = ch.charCodeAt(0);
      return (n < 32 && ch !== '\n' && ch !== '\t') || (n >= 127 && n <= 159);
    });
}

function isChallenge(value: unknown): value is LoginChallenge {
  const row = object(value);
  if (!row || !['awaiting_authorization', 'form', 'awaiting_callback'].includes(String(row.kind)) ||
      !boundedText(row.instructions, 1024)) return false;
  const fields = row.fields === undefined ? [] : row.fields;
  if (!Array.isArray(fields) || fields.length > 16) return false;
  if (row.kind === 'form' && fields.length === 0) return false;
  if (row.kind !== 'form' && fields.length !== 0) return false;
  if (row.poll_after_ms !== undefined && !integer(row.poll_after_ms, 0, 60000)) return false;
  const names = new Set<string>();
  return fields.every(field => {
    const entry = object(field);
    if (!entry || typeof entry.name !== 'string' || !/^[a-z0-9_]{1,32}$/.test(entry.name) ||
        !boundedText(entry.label, 128) || typeof entry.secret !== 'boolean' ||
        typeof entry.required !== 'boolean' || names.has(entry.name)) return false;
    names.add(entry.name);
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
  onStep: (action: 'submit' | 'poll', values: Record<string, string>) => void;
  onCallback: (callbackUrl: string) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [values, setValues] = useState<Record<string, string>>({});
  const [callbackUrl, setCallbackUrl] = useState('');
  const fields = session.challenge.fields ?? [];
  const fieldSignature = fields.map(field => field.name).join('|');
  useEffect(() => {
    setValues({});
    setCallbackUrl('');
  }, [session.id, session.phase, session.challenge.kind, session.challenge.instructions, fieldSignature]);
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
      {fields.length > 0 && <>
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
                <input
                  id={id}
                  className="rounded border px-2 py-1"
                  type={field.secret ? 'password' : 'text'}
                  autoComplete="off"
                  value={values[field.name] ?? ''}
                  disabled={disabled}
                  onChange={event => setValues(current => ({ ...current, [field.name]: event.target.value }))}
                />
              </label>
            );
          })}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={disabled} onClick={() => onStep('submit', values)}>
            {t('提交')}
          </Button>
          <Button variant="outline" size="sm" disabled={disabled} onClick={() => onStep('poll', {})}>
            {t('继续检查')}
          </Button>
        </div>
      </>}
      {session.challenge.kind === 'awaiting_callback' && (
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
      {fields.length === 0 && (
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={disabled} onClick={() => onStep('poll', {})}>
            {t('继续检查')}
          </Button>
        </div>
      )}
    </section>
  );
}

export default function PluginProviderAccounts(): JSX.Element {
  const { t } = useTranslation();
  const [state, setState] = useState<Accounts>({ kind: 'loading' });
  const [create, setCreate] = useState<CreateState>({ kind: 'closed' });
  const [selectedChannel, setSelectedChannel] = useState('');
  const [selectedLock, setSelectedLock] = useState('');
  const [tenant, setTenant] = useState('');
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const controller = useRef<AbortController | null>(null);
  const working = useRef(false);
  const refreshed = useRef(0);
  const createGeneration = useRef(0);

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
            typeof challenge.kind !== 'string' || ['awaiting_authorization', 'form', 'awaiting_callback'].includes(challenge.kind)) return raw;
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
    setCreate({ kind: 'loading' });
    try {
      const [locks, channels] = await Promise.all([
        listPluginSourceLocks(signal),
        loadChannels(signal),
      ]);
      if (!signal.aborted && generation === createGeneration.current) {
        setCreate({ kind: 'ready', locks, channels });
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

  const bind = () => {
    const ready = create.kind === 'ready' ? create : null;
    const channel = ready?.channels[Number(selectedChannel)];
    const lock = ready?.locks[Number(selectedLock)];
    if (!channel || !lock) return;
    void mutate(async signal => {
      try {
        const payload: Record<string, unknown> = {
          channel_id: channel.id,
          source_lock: lock,
        };
        if (tenant.trim() !== '') payload.tenant_id = tenant.trim();
        const { account } = await request(signal, PATH, payload);
        if (!isAccount(account) || account.status !== 'pending_login' || account.channel_id !== channel.id ||
            account.provider !== channel.provider || !sameEvidence(account.source_lock, lock)) {
          throw new Error('Invalid provider account receipt');
        }
        if (signal.aborted) return;
        setNotice(t('账号已绑定到供应渠道，尚未完成授权登录。'));
        setSelectedChannel('');
        setSelectedLock('');
        await reload(signal);
      } catch (error) {
        if (signal.aborted) return;
        if (status(error) === 422) {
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

  const runAction = (account: Account, action: 'login' | 'renew' | 'disable' | 'enable') => {
    void mutate(async signal => {
      try {
        const data = await request(signal, `${PATH}/${encodeURIComponent(account.id)}/${action}`, {
          expected_revision: account.revision,
        });
        if (action === 'login') {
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
        } else {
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
        }
      } catch (error) {
        if (signal.aborted) return;
        setNotice(describeFailure(
          error,
          action === 'login' ? '运行器尚未就绪，无法开始授权登录。'
            : '运行器尚未就绪，无法续期账号授权。'
        ));
      }
      if (!signal.aborted) await reload(signal);
    });
  };

  const runStep = (
    account: Account,
    session: Session,
    action: 'submit' | 'poll' | 'callback',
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
          if (!signal.aborted) setNotice(t('已提交，请按新的纯文本提示继续操作。'));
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

  const readyCreate = create.kind === 'ready' ? create : null;
  const boundChannel = readyCreate && selectedChannel !== '' ? readyCreate.channels[Number(selectedChannel)] : undefined;
  const boundLock = readyCreate && selectedLock !== '' ? readyCreate.locks[Number(selectedLock)] : undefined;

  return (
    <Card>
      <h2 className="mb-1 text-base font-semibold">{t('插件账号')}</h2>
      <p>{t('仅管理员管理的上游供应账号：账号绑定到插件供应渠道，凭据只以加密引用保存在服务端，不会返回浏览器、日志或路由快照。')}</p>
      <div role="status" aria-live="polite">{notice}</div>
      {state.kind === 'loading' && <SkeletonList rows={3} />}
      {state.kind === 'disabled' && <p>{t('当前部署未启用本地插件账号保管。')}</p>}
      {state.kind === 'error' && <p role="alert">{t('无法读取插件账号。')}</p>}
      {state.kind !== 'loading' && (
        <Button variant="outline" size="sm" disabled={pending} onClick={() => {
          const signal = controller.current?.signal;
          if (signal) void reload(signal);
        }}>{t('刷新列表')}</Button>
      )}
      {state.kind === 'ready' && <>
        {state.accounts.length === 0 ? <p>{t('暂无插件上游账号。')}</p> : (
          <ul className="my-3 flex list-none flex-col gap-3 p-0">
            {state.accounts.map(account => (
              <li key={account.id} className="flex flex-wrap items-center gap-2 border-b pb-3">
                <div className="min-w-0 flex-1 basis-60 break-words">
                  <strong>{account.source_lock.id} · {account.source_lock.version}</strong><br />
                  <span>{account.channel_id} · {account.provider} · {t('租户')} {account.tenant_id}</span><br />
                  <code className="text-xs">{account.id}</code>
                </div>
                <span>{t(STATUS_TEXT[account.status])}</span>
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
                {account.pre_enroll_account_id && <a href={`/channels?tab=plugin-accounts&account=${encodeURIComponent(account.pre_enroll_account_id)}`}>{t('查看此账号的模型')}</a>}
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
                {!state.unsupported.has(account.id) && account.status !== 'revoked' && <>
                  <Button variant="outline" size="sm" disabled={pending} onClick={() => runAction(account, 'login')}>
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
            ))}
          </ul>
        )}
        {create.kind === 'closed' && (
          <Button variant="outline" size="sm" disabled={pending} onClick={() => void loadCreateOptions()}>
            {t('绑定供应渠道')}
          </Button>
        )}
        {create.kind === 'loading' && <SkeletonList rows={1} />}
        {create.kind === 'error' && <>
          <p role="alert">{t('无法读取可绑定的渠道或来源记录。')}</p>
          <Button variant="outline" size="sm" disabled={pending} onClick={() => void loadCreateOptions()}>
            {t('重新读取')}
          </Button>
        </>}
        {readyCreate && (
          <section aria-label={t('绑定供应渠道')} className="mt-3 flex flex-wrap items-end gap-2">
            <Select label={t('插件供应渠道')} value={selectedChannel} disabled={pending}
              onChange={event => setSelectedChannel(event.target.value)}>
              <option value="">{t('选择插件供应渠道')}</option>
              {readyCreate.channels.map((channel, index) => (
                <option key={channel.id} value={String(index)}>{channel.id} · {channel.provider}</option>
              ))}
            </Select>
            <Select label={t('已记录的原包来源')} value={selectedLock} disabled={pending}
              onChange={event => setSelectedLock(event.target.value)}>
              <option value="">{t('选择已记录的来源')}</option>
              {readyCreate.locks.map((lock, index) => (
                <option key={`${lock.id}:${lock.version}:${lock.target}`} value={String(index)}>
                  {lock.id} · {lock.version} · {lock.archive_sha256.slice(0, 12)}
                </option>
              ))}
            </Select>
            <label className="grid gap-1">
              <span>{t('租户标识（可选）')}</span>
              <input
                className="rounded border px-2 py-1"
                value={tenant}
                maxLength={64}
                disabled={pending}
                onChange={event => setTenant(event.target.value)}
                placeholder="default"
              />
            </label>
            <Button size="sm" loading={pending} disabled={!boundChannel || !boundLock} onClick={bind}>
              {t('保存绑定')}
            </Button>
          </section>
        )}
      </>}
      <ConfirmDialog state={confirm} onClose={() => setConfirm(null)} />
    </Card>
  );
}
