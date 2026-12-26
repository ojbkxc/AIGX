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

/** The server returns the saved display queue. Preserve the first provider occurrence
 * as well as within-provider order; the independent filter menu can sort its labels. */
export function rowsByProvider<A extends Pick<Account, 'provider'>>(accounts: readonly A[]): ProviderAccountRow<A>[] {
  const map = new Map<string, A[]>();
  for (const account of accounts) {
    const list = map.get(account.provider);
    if (list) list.push(account);
    else map.set(account.provider, [account]);
  }
  return [...map.entries()]
    .map(([provider, rows]) => ({ provider, accounts: rows }));
}

export function statusCounts<A extends Pick<Account, 'status'>>(accounts: readonly A[]): AccountStatusCounts {
  const counts: AccountStatusCounts = { all: accounts.length, pending_login: 0, active: 0, disabled: 0, revoked: 0 };
  for (const account of accounts) counts[account.status] += 1;
  return counts;
}

export function matchesAccount(
  account: Pick<Account, 'provider' | 'status' | 'channel_id' | 'source_lock' | 'tenant_id' | 'label' | 'group'> & Partial<Pick<Account, 'id' | 'display_profile'>>,
  filter: { provider?: string; status?: string; query?: string; group?: string },
): boolean {
  if (filter.provider && account.provider !== filter.provider) return false;
  if (filter.status && account.status !== filter.status) return false;
  if (filter.group && (account.group ?? '') !== filter.group) return false;
  const query = (filter.query ?? '').trim().toLowerCase();
  if (!query) return true;
  return [account.id, account.label, account.display_profile?.name, account.display_profile?.nickname,
    account.display_profile?.email, account.group, account.channel_id, account.provider, account.tenant_id, account.source_lock.id, account.status]
    .some(value => typeof value === 'string' && value.toLowerCase().includes(query));
}

/** 已保存自定义分组的去重清单（按名称排序；不含空值）。 */
export function customGroups(accounts: readonly Pick<Account, 'group'>[]): string[] {
  const groups = new Set<string>();
  for (const account of accounts) {
    const group = account.group?.trim();
    if (group) groups.add(group);
  }
  return [...groups].sort((a, b) => a.localeCompare(b));
}

/** 已选但在当前筛选下不可见的账号 id（批量操作绝不能静默执行它们）。 */
export function hiddenSelectionIds(
  visible: readonly Pick<Account, 'id'>[],
  selected: ReadonlySet<string>,
): string[] {
  const visibleIds = new Set(visible.map(account => account.id));
  return [...selected].filter(id => !visibleIds.has(id));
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
  if (remaining <= 0) return { kind: 'expired', days: Math.max(1, Math.round(-remaining / DAY_MS)) };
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

/** AIGX label is an administrator-assigned remark. Otherwise use the saved
 * public profile; A2A's email-first families are matched by exact provider ID.
 * The registry UUID is the honest fallback, not the shared plugin name. */
export function displayName(account: Partial<Pick<Account, 'label' | 'source_lock' | 'id' | 'provider' | 'display_profile'>>): string {
  const label = account.label?.trim();
  if (label) return label;
  const profile = account.display_profile;
  const provider = account.provider?.toLowerCase().replace(/^agent2api-wasm-/, '');
  const emailFirst = ['qoder', 'qoder-intl', 'autoclaw-intl', 'accio', 'accio-cn'].includes(provider ?? '');
  return (emailFirst && profile?.email) || profile?.nickname || profile?.name || profile?.email ||
    account.id || (account.source_lock ? sourceLabel(account.source_lock) : '');
}

/**
 * 把后端返回的列表当作当前展示顺序（列表已按服务端 order 排好），
 * 交换同一 provider 分组内相邻两项后得到新的整队 queue。
 * `delta` 为 -1（上移）/ +1（下移）；已在边缘时返回 null（按钮不可用）。
 */
export function moveWithinProviderGroup(
  accounts: readonly Pick<Account, 'id' | 'provider'>[],
  accountId: string,
  delta: -1 | 1,
): string[] | null {
  const queue = accounts.map(account => account.id);
  const index = queue.indexOf(accountId);
  if (index < 0) return null;
  const provider = accounts.find(account => account.id === accountId)?.provider;
  if (!provider) return null;
  const sameGroup = queue
    .map((id, position) => ({ id, position }))
    .filter(entry => accounts.find(account => account.id === entry.id)?.provider === provider)
    .map(entry => entry.position);
  const row = sameGroup.indexOf(index);
  const targetRow = row + delta;
  if (targetRow < 0 || targetRow >= sameGroup.length) return null;
  const target = sameGroup[targetRow];
  [queue[index], queue[target]] = [queue[target], queue[index]];
  return queue;
}

/** Reinsert at a known provider-local anchor; keep other providers' queue slots unchanged. */
export function moveToAccountAnchor(
  accounts: readonly Pick<Account, 'id' | 'provider'>[], sourceId: string, targetId: string, after: boolean,
): string[] | null {
  if (sourceId === targetId) return null;
  const source = accounts.find(row => row.id === sourceId);
  if (!source || accounts.find(row => row.id === targetId)?.provider !== source.provider) return null;
  const original = accounts.filter(row => row.provider === source.provider).map(row => row.id);
  const moved = original.filter(id => id !== sourceId);
  moved.splice(moved.indexOf(targetId) + Number(after), 0, sourceId);
  if (moved.every((id, i) => id === original[i])) return null;
  let index = 0;
  return accounts.map(row => row.provider === source.provider ? moved[index++] : row.id);
}

/** 批量选择的全选语义：当前可见集合全部已选 → 全选态。 */
export function selectionSummary(visible: readonly Pick<Account, 'id'>[], selected: ReadonlySet<string>): {
  allPicked: boolean;
  somePicked: boolean;
} {
  const pickedVisible = visible.filter(account => selected.has(account.id)).length;
  return {
    allPicked: visible.length > 0 && pickedVisible === visible.length,
    somePicked: pickedVisible > 0 && pickedVisible < visible.length,
  };
}
