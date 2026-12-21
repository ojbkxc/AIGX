/**
 * 「账号」页纯函数：provider 分组、状态计数、凭据展示、来源摘要。
 * 组件只做渲染，口径全部在这里，便于单测固定。
 */
import type { Account, AccountStatus, CredentialStatus } from './types';

export type AccountStatusCounts = Record<AccountStatus | 'all', number>;

export type ProviderGroup = {
  provider: string;
  total: number;
  pendingLogin: number;
  active: number;
  disabled: number;
  revoked: number;
};

export type ProviderAccountRow<A> = { provider: string; accounts: A[] };

/** 按 provider 聚合账号；provider 按名称排序，组内保持入参顺序。 */
export function groupByProvider(accounts: readonly Pick<Account, 'provider' | 'status'>[]): ProviderGroup[] {
  const map = new Map<string, ProviderGroup>();
  for (const account of accounts) {
    let group = map.get(account.provider);
    if (!group) {
      group = { provider: account.provider, total: 0, pendingLogin: 0, active: 0, disabled: 0, revoked: 0 };
      map.set(account.provider, group);
    }
    group.total += 1;
    if (account.status === 'pending_login') group.pendingLogin += 1;
    else if (account.status === 'active') group.active += 1;
    else if (account.status === 'disabled') group.disabled += 1;
    else if (account.status === 'revoked') group.revoked += 1;
  }
  return [...map.values()].sort((a, b) => a.provider.localeCompare(b.provider));
}

/** 当前可见账号按 provider 分组，组内保持入参顺序。 */
export function rowsByProvider<A extends Pick<Account, 'provider'>>(accounts: readonly A[]): ProviderAccountRow<A>[] {
  const map = new Map<string, A[]>();
  for (const account of accounts) {
    const list = map.get(account.provider);
    if (list) list.push(account);
    else map.set(account.provider, [account]);
  }
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([provider, rows]) => ({ provider, accounts: rows }));
}

export function statusCounts<A extends Pick<Account, 'status'>>(accounts: readonly A[]): AccountStatusCounts {
  const counts: AccountStatusCounts = { all: accounts.length, pending_login: 0, active: 0, disabled: 0, revoked: 0 };
  for (const account of accounts) counts[account.status] += 1;
  return counts;
}

export function matchesAccount(
  account: Pick<Account, 'provider' | 'status' | 'channel_id' | 'source_lock' | 'tenant_id'>,
  filter: { provider?: string; status?: string; query?: string },
): boolean {
  if (filter.provider && account.provider !== filter.provider) return false;
  if (filter.status && account.status !== filter.status) return false;
  const query = (filter.query ?? '').trim().toLowerCase();
  if (!query) return true;
  return [account.channel_id, account.provider, account.tenant_id, account.source_lock.id, account.status]
    .some(value => value.toLowerCase().includes(query));
}

/** 相对到期（毫秒时间戳）：返回结构化结果，由调用方用 i18n 渲染。 */
export type ExpiryState =
  | { kind: 'none' }
  | { kind: 'expired'; days: number }
  | { kind: 'soon'; days: number }
  | { kind: 'later'; days: number };

const DAY_MS = 24 * 60 * 60 * 1000;

export function expiryState(expiresAtMs: number | null, now: number, soonDays = 3): ExpiryState {
  if (typeof expiresAtMs !== 'number' || !Number.isFinite(expiresAtMs)) return { kind: 'none' };
  const remaining = expiresAtMs - now;
  if (remaining <= 0) return { kind: 'expired', days: Math.ceil(-remaining / DAY_MS) };
  const days = Math.ceil(remaining / DAY_MS);
  return days <= soonDays ? { kind: 'soon', days } : { kind: 'later', days };
}

/**
 * 凭据展示：服务端只返回「是否保管 / 版本 / 更新时间 / 到期时间」，
 * 浏览器拿不到 token 明文，所以不存在「凭据尾号」，这里只描述版本与时效。
 */
export type CredentialView =
  | { kind: 'absent' }
  | { kind: 'present'; version: number; updatedAtMs: number; expiry: ExpiryState };

export function credentialView(credential: CredentialStatus, now: number): CredentialView {
  if (!credential.present) return { kind: 'absent' };
  return {
    kind: 'present',
    version: credential.version ?? 0,
    updatedAtMs: credential.updated_at_ms ?? 0,
    expiry: expiryState(credential.expires_at_ms, now),
  };
}

export function formatDateTime(ms: number, locale: string): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

export function sourceLabel(source: Pick<Account['source_lock'], 'id' | 'version'>): string {
  return `${source.id} · ${source.version}`;
}
