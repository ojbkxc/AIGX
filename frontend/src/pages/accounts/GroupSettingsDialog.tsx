import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp } from 'lucide-react';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import ProviderGroupsPanel from './groups/ProviderGroupsPanel';
import AutoSortRulesPanel from './groups/AutoSortRulesPanel';
import { displayName } from './mappers';
import {
  createAccountGroup, deleteAccountGroup, failureStatus, listAccountGroups, updateAccountGroup,
  type AccountGroup,
} from './api';
import type { Account } from './types';

/**
 * 「分组设置」弹窗（对照 A2A `accounts-group-settings.tsx`）。
 *
 * ── 两类「组」别混 ─────────────────────────────────────────────
 * 1. **服务端分组**（`/api/plugins/provider-accounts/groups`）：管理员给账号打的 `group`
 *    标签的集合，有名称、顺序与账号数。这里做真正的分组管理：新建 / 重命名 / 上移下移 /
 *    删除（删除只清空该组账号的分组标签，**不删账号**）。
 * 2. **账号表的分组带**：按 provider 分组，组顺序 + 组内顺位先在本弹窗里排成草稿，
 *    点「保存排序」才编译成整队、经 `reorderAccounts` 提交一次——不在每次点箭头时各发一次
 *    请求，避免半途中断留下半截队列。
 *
 * 后端没有的能力（按积分/余额/添加时间自动排序规则、默认展开收起、组内并发上限、
 * 本组代理）不画，底部如实列出。服务端分组接口失败时如实显示失败原因，不假装成功。
 */

export type GroupOrderInput = {
  /** 分组带当前顺序（provider 名）。 */
  groupOrder: string[];
  /** 每个组内的账号（按服务端队列顺序）。 */
  members: Record<string, Account[]>;
};

/** 数组内的一次「上移/下移」；越界返回 null（调用方据此不发请求）。 */
export function moveInList<T>(list: readonly T[], index: number, delta: -1 | 1): T[] | null {
  const target = index + delta;
  if (index < 0 || index >= list.length || target < 0 || target >= list.length) return null;
  const next = [...list];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

/**
 * 把「组顺序 + 组内顺位」编译成服务端整队（`reorderAccounts` 的入参）。
 *
 * 只重排 `members` 里出现的账号；`members` 之外（被筛选/隐藏掉的）账号**原样不动**，
 * 所以这里对未覆盖的账号直接返回 null——由调用方决定是否只提交覆盖到的部分。
 */
export function queueFromGroups(
  accountQueue: readonly Pick<Account, 'id' | 'provider'>[],
  groupOrder: readonly string[],
  members: Readonly<Record<string, readonly Pick<Account, 'id'>[]>>,
): string[] | null {
  const known = new Map(accountQueue.map((account, index) => [account.id, { index, provider: account.provider }]));
  const placed = new Set<string>();
  for (const provider of groupOrder) {
    for (const account of members[provider] ?? []) {
      const row = known.get(account.id);
      // 跨组挪动或未知账号一律拒绝：组是 provider，不能把 A 家的账号塞进 B 家
      if (!row || row.provider !== provider || placed.has(account.id)) return null;
      placed.add(account.id);
    }
  }
  if (placed.size !== known.size) return null;
  // 输出按「组顺序 → 组内顺位」铺开；同一 provider 的账号必须在整队里连续，
  // 否则服务端的组内编号会与实际分组带不一致。
  const out: string[] = [];
  for (const provider of groupOrder) {
    const ids = (members[provider] ?? []).map(account => account.id);
    if (ids.length === 0) continue;
    out.push(...ids);
  }
  return out.length === known.size ? out : null;
}

/** 组顺序与账号队列是否真的变了（没变就不发请求）。 */
export function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/** 服务端分组按 order 升序展示（同 order 保持后端返回的先后——稳定排序，不按名字重排）。 */
export function sortServerGroups(groups: readonly AccountGroup[]): AccountGroup[] {
  return [...groups].sort((a, b) => a.order - b.order);
}

/** 把分组接口的失败翻成一句可读原因（带 HTTP 状态，不吞错）。 */
export function groupFailureText(error: unknown, t: (key: string, vars?: Record<string, unknown>) => string): string {
  const status = failureStatus(error);
  if (status === 409) return t('分组已变化，请刷新后重试。');
  if (status === 404) return t('分组不存在或已被删除。');
  if (status === 400 || status === 422) return t('分组名不合法，请换一个名称。');
  return status === undefined ? t('分组操作失败，请检查网络后重试。') : t('分组操作失败（HTTP {{status}}）。', { status });
}

type Notice = { kind: 'ok' | 'error'; text: string };

export default function GroupSettingsDialog({ open, groups, pending, onClose, onSave, onChanged, onFilterProviders }: {
  open: boolean;
  groups: GroupOrderInput;
  pending: boolean;
  onClose: () => void;
  /** 提交整队：`queue` 是 `reorderAccounts` 要的顺序。 */
  onSave: (queue: string[]) => void;
  /** 服务端分组发生变更（新建/重命名/移动/删除）后通知页面刷新账号列表。 */
  onChanged?: () => void;
  onFilterProviders?: (providers: string[]) => void;
}) {
  const { t } = useTranslation();
  return (
    <Modal open={open} onClose={onClose} size="md" title={t('分组设置')}>
      {/* 打开即按当前顺序初始化草稿；key 保证换账号/重开时草稿不串 */}
      <GroupSettingsBody key={JSON.stringify([groups.groupOrder, Object.keys(groups.members)])}
        groups={groups} pending={pending} onClose={onClose} onSave={onSave} onChanged={onChanged} onFilterProviders={onFilterProviders} />
    </Modal>
  );
}

function ServerGroupsSection({ onChanged }: { onChanged?: () => void }) {
  const { t } = useTranslation();
  const [groups, setGroups] = useState<AccountGroup[] | null>(null);
  const [loadError, setLoadError] = useState<string>('');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  const [newName, setNewName] = useState('');
  const [renaming, setRenaming] = useState<{ name: string; value: string } | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const mounted = useRef(true);

  const load = () => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoadError('');
    void listAccountGroups(controller.signal).then(
      rows => { if (!controller.signal.aborted) setGroups(rows); },
      error => {
        if (controller.signal.aborted) return;
        // 读不到就如实说，不把空列表当「没有分组」。
        setLoadError(groupFailureText(error, t));
      },
    ).finally(() => { if (request.current === controller) request.current = null; });
  };

  useEffect(() => {
    mounted.current = true;
    load();
    return () => { mounted.current = false; request.current?.abort(); request.current = null; };
    // 只在挂载时拉一次；「重试」走 load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const run = async (action: (signal: AbortSignal) => Promise<AccountGroup[]>, okText: string): Promise<boolean> => {
    if (busy || request.current) return false;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setNotice(null);
    try {
      const rows = await action(controller.signal);
      if (controller.signal.aborted) return false;
      setGroups(rows);
      setNotice({ kind: 'ok', text: okText });
      onChanged?.();
      return true;
    } catch (error) {
      if (controller.signal.aborted) return false;
      setNotice({ kind: 'error', text: groupFailureText(error, t) });
      // 失败后重新读一次，让界面回到服务端的真实状态（不假装刚才的修改生效了）。
      try {
        const rows = await listAccountGroups(controller.signal);
        if (!controller.signal.aborted) setGroups(rows);
      } catch { /* 读不回就保留旧列表，错误提示已经说明刚才的操作失败 */ }
      return false;
    } finally {
      if (request.current === controller) request.current = null;
      if (mounted.current) setBusy(false);
    }
  };

  const sorted = useMemo(() => (groups ? sortServerGroups(groups) : []), [groups]);

  const create = () => {
    const name = newName.trim();
    if (!name) return;
    // 只有真的成功才清空输入框；失败时保留用户输入以便改名重试。
    void run(signal => createAccountGroup(signal, name), t('分组已新建。')).then(ok => { if (ok) setNewName(''); });
  };

  const rename = () => {
    if (!renaming) return;
    const next = renaming.value.trim();
    const current = groups?.find(row => row.name === renaming.name);
    if (!next || next === renaming.name) { setRenaming(null); return; }
    const patch: { name: string; expected_revision?: AccountGroup['revision'] } = { name: next };
    if (current?.revision !== undefined) patch.expected_revision = current.revision;
    void run(signal => updateAccountGroup(signal, renaming.name, patch), t('分组已重命名。')).then(ok => { if (ok) setRenaming(null); });
  };

  const move = (index: number, delta: -1 | 1) => {
    const moved = sorted[index];
    const neighbour = sorted[index + delta];
    if (!moved || !neighbour) return;
    void run(async signal => {
      // 后端 `PATCH {order}` 只改这一条、不归一化其余分组（见 provider_accounts.rs
      // 的 update_group），所以这里**显式交换两组的 order**，各发一次，后端不会把
      // 另一组挪走；返回最后一次的列表，由调用方回写。
      const movedOrder = moved.order;
      const neighbourOrder = neighbour.order;
      if (movedOrder === neighbourOrder) {
        // 同 order 时按后端 name 兜底排序，交换等于没变——改用相邻档位错开。
        await updateAccountGroup(signal, moved.name, { order: neighbourOrder });
        return updateAccountGroup(signal, neighbour.name, { order: movedOrder + (delta < 0 ? -1 : 1) });
      }
      await updateAccountGroup(signal, moved.name, { order: neighbourOrder });
      return updateAccountGroup(signal, neighbour.name, { order: movedOrder });
    }, t('分组顺序已更新。'));
  };

  const remove = (name: string) => {
    setConfirmingDelete(null);
    void run(signal => deleteAccountGroup(signal, name), t('分组已删除；该组账号的分组标签已清空，账号本身未删除。'));
  };

  return (
    <section className="pa-group-section pa-server-groups" aria-label={t('服务端分组')}>
      <h4>{t('服务端分组')}<span className="pa-muted"> · {t('账号的分组标签集合，可新建 / 重命名 / 排序 / 删除')}</span></h4>
      {loadError && (
        <p role="alert" className="pa-usage-note">
          {loadError}
          <Button size="xs" variant="outline" disabled={busy} onClick={load}>{t('重试')}</Button>
        </p>
      )}
      {groups === null && !loadError && <p className="pa-muted">{t('正在读取分组…')}</p>}
      {groups !== null && sorted.length === 0 && (
        <p className="pa-muted">{t('还没有服务端分组。可在下面新建，或到「账号设置」里给账号填分组标签。')}</p>
      )}
      {groups !== null && sorted.length > 0 && (
        <ol className="pa-server-group-list">
          {sorted.map((row, index) => (
            <li key={row.name} className="pa-server-group-row">
              {renaming?.name === row.name
                ? (
                  <span className="pa-server-group-rename">
                    <input className="pa-input" aria-label={t('分组的新名称')} value={renaming.value} maxLength={64}
                      disabled={busy}
                      onChange={event => setRenaming({ name: row.name, value: event.target.value })} />
                    <Button size="xs" variant="outline" disabled={busy || !renaming.value.trim()} onClick={rename}>{t('保存名称')}</Button>
                    <Button size="xs" variant="ghost" disabled={busy} onClick={() => setRenaming(null)}>{t('取消')}</Button>
                  </span>
                )
                : (
                  <>
                    <strong className="pa-server-group-name">{row.name}</strong>
                    <span className="pa-muted">{t('{{n}} 个账号', { n: row.account_count })}</span>
                    <span className="pa-muted">{t('顺序')} {row.order}</span>
                    <button type="button" className="pa-icon-btn" disabled={busy || index === 0}
                      aria-label={`${t('上移分组')} ${row.name}`} onClick={() => move(index, -1)}>
                      <ArrowUp size={13} aria-hidden />
                    </button>
                    <button type="button" className="pa-icon-btn" disabled={busy || index === sorted.length - 1}
                      aria-label={`${t('下移分组')} ${row.name}`} onClick={() => move(index, 1)}>
                      <ArrowDown size={13} aria-hidden />
                    </button>
                    <Button size="xs" variant="ghost" disabled={busy}
                      onClick={() => { setRenaming({ name: row.name, value: row.name }); setConfirmingDelete(null); }}>
                      {t('重命名')}
                    </Button>
                    <Button size="xs" variant="ghost" disabled={busy}
                      onClick={() => { setConfirmingDelete(row.name); setRenaming(null); }}>
                      {t('删除分组')}
                    </Button>
                  </>
                )}
              {confirmingDelete === row.name && (
                <div role="group" aria-label={t('确认删除分组')} className="pa-server-group-confirm">
                  <p>{t('删除分组只清空该组账号的分组标签，不删除任何账号。')}</p>
                  <Button size="xs" variant="danger" disabled={busy} onClick={() => remove(row.name)}>{t('确认删除分组')}</Button>
                  <Button size="xs" variant="ghost" disabled={busy} onClick={() => setConfirmingDelete(null)}>{t('取消')}</Button>
                </div>
              )}
            </li>
          ))}
        </ol>
      )}
      <div className="pa-server-group-new">
        <input className="pa-input" aria-label={t('新分组名')} placeholder={t('例如：主力 / 备用')} value={newName}
          maxLength={64} disabled={busy || groups === null}
          onChange={event => setNewName(event.target.value)} />
        <Button size="sm" disabled={busy || groups === null || !newName.trim()} onClick={create}>{t('新建分组')}</Button>
      </div>
      {notice && (
        <p role={notice.kind === 'error' ? 'alert' : 'status'} className="pa-usage-note">{notice.text}</p>
      )}
    </section>
  );
}

function GroupSettingsBody({ groups, pending, onClose, onSave, onChanged, onFilterProviders }: {
  groups: GroupOrderInput;
  pending: boolean;
  onClose: () => void;
  onSave: (queue: string[]) => void;
  onChanged?: () => void;
  onFilterProviders?: (providers: string[]) => void;
}) {
  const { t } = useTranslation();
  const [order, setOrder] = useState<string[]>(groups.groupOrder);
  const [members, setMembers] = useState<Record<string, Account[]>>(groups.members);
  const [showRules, setShowRules] = useState(false);
  const [selectedGroup, setSelectedGroup] = useState<string>(groups.groupOrder[0] ?? '');
  const accountQueue = groups.groupOrder.flatMap(provider => groups.members[provider] ?? []);
  const queue = queueFromGroups(accountQueue, order, members);
  const original = accountQueue.map(account => account.id);
  const dirty = !sameOrder(queue ?? original, original) || !sameOrder(order, groups.groupOrder);
  const canSave = !!queue && dirty && !pending;

  const moveGroup = (index: number, delta: -1 | 1) => {
    const next = moveInList(order, index, delta);
    if (next) setOrder(next);
  };
  const moveMember = (index: number, delta: -1 | 1) => {
    const current = members[selectedGroup] ?? [];
    const next = moveInList(current, index, delta);
    if (next) setMembers(previous => ({ ...previous, [selectedGroup]: next }));
  };

  return (
    <div className="pa-settings">
      <ServerGroupsSection onChanged={onChanged} />
      <ProviderGroupsPanel providers={groups.groupOrder} onSaveSettled={onChanged} onFilter={dirty || pending ? undefined : onFilterProviders} />

      <section className="pa-group-section" aria-label={t('组顺序')}>
        <h4>{t('组顺序')}<span className="pa-muted"> · {t('仅调整显示顺序，不影响派发优先级。')}</span></h4>
        <ol className="pa-group-order">
          {order.map((provider, index) => (
            <li key={provider} className="pa-group-order-row">
              <button type="button" className="pa-group-name" aria-pressed={provider === selectedGroup}
                onClick={() => setSelectedGroup(provider)}>{provider}</button>
              <span className="pa-muted">{(members[provider] ?? []).length}</span>
              <button type="button" className="pa-icon-btn" disabled={pending || index === 0}
                aria-label={`${t('上移分组')} ${provider}`}
                onClick={() => moveGroup(index, -1)}><ArrowUp size={13} aria-hidden /></button>
              <button type="button" className="pa-icon-btn" disabled={pending || index === order.length - 1}
                aria-label={`${t('下移分组')} ${provider}`}
                onClick={() => moveGroup(index, 1)}><ArrowDown size={13} aria-hidden /></button>
            </li>
          ))}
        </ol>
      </section>

      <section className="pa-group-section" aria-label={t('组内顺位')}>
        <h4>{t('组内顺位')}<span className="pa-muted"> · {selectedGroup || t('未选择分组')}</span></h4>
        {(members[selectedGroup] ?? []).length === 0
          ? <p className="pa-muted">{t('这一组没有账号。')}</p>
          : (
            <ol className="pa-group-members">
              {(members[selectedGroup] ?? []).map((account, index, all) => (
                <li key={account.id} className="pa-group-member-row">
                  <span className="pa-rank">#{index + 1}</span>
                  <span className="pa-group-member-name">{displayName(account)}</span>
                  <span className="pa-muted">{account.status}</span>
                  <button type="button" className="pa-icon-btn" disabled={pending || index === 0}
                    aria-label={`${t('上移')} ${displayName(account)}`}
                    onClick={() => moveMember(index, -1)}><ArrowUp size={13} aria-hidden /></button>
                  <button type="button" className="pa-icon-btn" disabled={pending || index === all.length - 1}
                    aria-label={`${t('下移')} ${displayName(account)}`}
                    onClick={() => moveMember(index, 1)}><ArrowDown size={13} aria-hidden /></button>
                </li>
              ))}
            </ol>
          )}
      </section>

      {selectedGroup && <section className="pa-group-section">
        <Button variant="outline" size="sm" aria-expanded={showRules} disabled={pending || dirty}
          onClick={() => setShowRules(v => !v)}>{t('提供商显示排序规则')}</Button>
        {showRules && !pending && !dirty && <AutoSortRulesPanel key={selectedGroup} provider={selectedGroup}
          members={groups.members[selectedGroup]?.map(a => a.id) ?? []}
          onApplied={() => { onChanged?.(); onClose(); }} />}
      </section>}

      <details className="pa-group-unsupported">
        <summary>{t('本版本没有的组设置')}</summary>
        <ul>
          <li>{t('按积分到期 / 可用余额 / 添加时间自动排序：暂无可靠历史数据；支持按凭据到期时间调整显示顺序。')}</li>
          <li>{t('默认展开或收起、新账号落到组首还是组尾、组内并发上限、本组代理：AIGX 无对应存储。')}</li>
        </ul>
      </details>

      {!queue && (
        <p role="alert" className="pa-usage-note">
          {t('当前视图没有完整列出所有账号（例如正在筛选或折叠），无法拼出完整队列；请先清除筛选与折叠再调整分组顺序。')}
        </p>
      )}

      <div className="pa-login-actions">
        <Button size="sm" variant="ghost" disabled={pending} onClick={onClose}>{t('关闭')}</Button>
        <Button size="sm" disabled={!canSave} onClick={() => { if (queue) onSave(queue); }}>
          {pending ? t('保存中…') : t('保存排序')}
        </Button>
      </div>
    </div>
  );
}
