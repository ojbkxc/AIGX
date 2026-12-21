/**
 * 插件上游账号 API —— 薄封装 `/api/plugins/provider-accounts*` 与
 * `/api/plugins/accounts/pre-enrollments*`。
 *
 * 与既有 `pages/PluginProviderAccounts.tsx` 调用的是同一组后端接口；这里只把
 * 请求 / 错误归一（带 status 与 blockers）提取出来，供账号页各组件共用。
 */
import { authHeaders, handleUnauthorized } from '../../api/auth-session';
import { listPluginSourceLocks, type PluginSourceMatch } from '../../api/pluginPreview';
import {
  ACCOUNT_PATH, PRE_ENROLLMENTS_PATH, PROVIDER_ID, SLUG, UUID,
  isAccount, isPreEnrollment, isSession, object,
  type Account, type BatchActionKind, type BatchItemOutcome, type CreateOptions, type PreEnrollment, type Session,
} from './types';

export type ApiFailure = Error & { status?: number; blockers?: string[] };

export function failureStatus(error: unknown): number | undefined {
  const value = object(error)?.status;
  return typeof value === 'number' ? value : undefined;
}

export function failureBlockers(error: unknown): string[] {
  const value = object(error)?.blockers;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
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
    try {
      const envelope = object(await response.json());
      if (Array.isArray(envelope?.blockers)) {
        blockers = envelope.blockers.filter((item): item is string => typeof item === 'string').slice(0, 8);
      }
    } catch { /* ignore non-JSON error bodies */ }
    const failure: ApiFailure = Object.assign(new Error('Provider account request failed'), {
      status: response.status, blockers,
    });
    throw failure;
  }
  const envelope = object(await response.json());
  const data = object(envelope?.data);
  if (envelope?.success !== true || !data) throw new Error('Invalid provider account response');
  return data;
}

export async function listProviderAccounts(signal: AbortSignal): Promise<{ accounts: unknown[] }> {
  const data = await call(signal, ACCOUNT_PATH);
  if (!Array.isArray(data.accounts)) throw new Error('Invalid account list');
  return { accounts: data.accounts };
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

export async function listPluginChannels(signal: AbortSignal): Promise<{ id: string; provider: string }[]> {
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
    if (!SLUG.test(row.id) || !PROVIDER_ID.test(row.plugin_provider)) continue;
    channels.push({ id: row.id, provider: row.plugin_provider });
    if (channels.length > 128) break;
  }
  return channels;
}

export async function loadCreateOptions(signal: AbortSignal): Promise<CreateOptions> {
  const [locks, channels, preEnrollments] = await Promise.all([
    listPluginSourceLocks(signal),
    listPluginChannels(signal),
    listPreEnrollments(signal),
  ]);
  return { locks: locks as PluginSourceMatch[], channels, preEnrollments };
}

export async function createProviderAccount(
  signal: AbortSignal,
  input: { channelId: string; lock: PluginSourceMatch; preEnrollment: PreEnrollment; tenant: string },
): Promise<Account> {
  const payload: Record<string, unknown> = {
    channel_id: input.channelId,
    source_lock: input.lock,
    pre_enroll_account_id: input.preEnrollment.id,
    expected_pre_enroll_revision: input.preEnrollment.revision,
  };
  if (input.tenant.trim() !== '') payload.tenant_id = input.tenant.trim();
  const { account } = await call(signal, ACCOUNT_PATH, payload);
  if (!isAccount(account)) throw new Error('Invalid provider account receipt');
  return account;
}

export async function discoverLoginMethods(signal: AbortSignal, accountId: string): Promise<unknown[]> {
  const data = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(accountId)}/login-methods`);
  return Array.isArray(data.methods) ? data.methods : [];
}

export async function startLogin(
  signal: AbortSignal,
  account: Pick<Account, 'id' | 'revision'>,
  options?: { methodIndex?: number; inputs?: Record<string, string>; mode?: string },
): Promise<{ outcome: 'challenge' | 'authorized'; session?: Session; account?: Account }> {
  const payload: Record<string, unknown> = { expected_revision: account.revision };
  if (options?.methodIndex !== undefined) payload.method_index = options.methodIndex;
  const inputs = Object.fromEntries(Object.entries(options?.inputs ?? {}).filter(([, value]) => value !== ''));
  if (Object.keys(inputs).length > 0) payload.inputs = inputs;
  if (options?.mode) payload.mode = options.mode;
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
  source: { source: 'desktop' | 'manual'; methodIndex?: number; inputs?: Record<string, string> },
): Promise<Account> {
  const payload: Record<string, unknown> = { expected_revision: account.revision, source: source.source };
  if (source.source === 'manual' && source.methodIndex !== undefined) payload.method_index = source.methodIndex;
  if (source.source === 'manual' && source.inputs && Object.keys(source.inputs).length > 0) payload.inputs = source.inputs;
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

/** 设置/清空管理员备注名（PATCH /:id；空串与 null 等价于清空）。 */
export async function updateAccountLabel(
  signal: AbortSignal,
  account: Pick<Account, 'id' | 'revision'>,
  label: string | null,
): Promise<Account> {
  const { account: result } = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(account.id)}`, {
    expected_revision: account.revision,
    label,
  }, 'PATCH');
  if (!isAccount(result) || result.id !== account.id) throw new Error('Invalid label receipt');
  return result;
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
  if (!Array.isArray(results)) throw new Error('Invalid batch receipt');
  return results.map(row => {
    const entry = object(row);
    if (!entry || typeof entry.id !== 'string') throw new Error('Invalid batch receipt');
    if (entry.ok === true) {
      if (!isAccount(entry.account)) throw new Error('Invalid batch receipt');
      return { id: entry.id, ok: true, account: entry.account };
    }
    return { id: entry.id, ok: false, error: typeof entry.error === 'string' ? entry.error : 'unknown' };
  });
}

export async function linkPrivateCatalog(
  signal: AbortSignal,
  account: Pick<Account, 'id' | 'revision'>,
): Promise<Account> {
  const { account: result } = await call(signal, `${ACCOUNT_PATH}/${encodeURIComponent(account.id)}/catalog/link`, {
    expected_revision: account.revision,
  });
  if (!isAccount(result) || result.id !== account.id) throw new Error('Invalid private catalog link receipt');
  return result;
}

type StepAction = 'submit' | 'poll' | 'callback' | 'sms_send' | 'sms_verify';

export async function stepSession(
  signal: AbortSignal,
  account: Pick<Account, 'id' | 'revision'>,
  session: Pick<Session, 'id'>,
  action: StepAction,
  values: Record<string, string>,
  callbackUrl?: string,
): Promise<{ outcome: 'challenge' | 'authorized'; session?: Session; account?: Account }> {
  const body = action === 'callback'
    ? { expected_revision: account.revision, action, callback_url: callbackUrl }
    : { expected_revision: account.revision, action, form_values: values };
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
