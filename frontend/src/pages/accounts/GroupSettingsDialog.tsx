import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp } from 'lucide-react';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import { displayName } from './mappers';
import type { Account } from './types';

/**
 * 「分组设置」弹窗（对照 A2A `accounts-group-settings.tsx` 的组顺序 / 组内顺位两节）。
 *
 * ── 能做什么、为什么只有这些 ─────────────────────────────────
 * AIGX 的「组」= 已安装插件的 provider（账号表按 provider 分组），组内的先后就是
 * 服务端队列顺序（`reorderAccounts`）。所以这里只提供两件事：
 *   · **组顺序**：调整分组带从上到下的先后；
 *   · **组内顺位**：调整勾选这一组的账号先后。
 * 两组都先在本弹窗里排好，点「保存排序」才发一次 `reorderAccounts`——不在每次点箭头时
 * 各发一次请求，避免半途中断留下一个既不是旧顺序也不是新顺序的队列。
 *
 * A2A 的组名编辑、按积分/余额/添加时间的自动排序规则、默认展开、新账号落组首/组尾、
 * 组内并发上限、本组代理都需要后端存储；AIGX 没有分组 CRUD，也没有排序规则接口，
 * 所以这些**不画**——底部「本版本没有的组设置」如实列出，避免看起来像漏了。
 *
 * 组名（管理员给账号起的 `group` 标签）是**每个账号自己的字段**，不是组属性；
 * 编辑它在账号设置里改，这里只在组标题下提示一句。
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

export default function GroupSettingsDialog({ open, groups, pending, onClose, onSave }: {
  open: boolean;
  groups: GroupOrderInput;
  pending: boolean;
  onClose: () => void;
  /** 提交整队：`queue` 是 `reorderAccounts` 要的顺序。 */
  onSave: (queue: string[]) => void;
}) {
  const { t } = useTranslation();
  return (
    <Modal open={open} onClose={onClose} size="md" title={t('分组设置')}>
      {/* 打开即按当前顺序初始化草稿；key 保证换账号/重开时草稿不串 */}
      <GroupSettingsBody key={JSON.stringify([groups.groupOrder, Object.keys(groups.members)])}
        groups={groups} pending={pending} onClose={onClose} onSave={onSave} />
    </Modal>
  );
}

function GroupSettingsBody({ groups, pending, onClose, onSave }: {
  groups: GroupOrderInput;
  pending: boolean;
  onClose: () => void;
  onSave: (queue: string[]) => void;
}) {
  const { t } = useTranslation();
  const [order, setOrder] = useState<string[]>(groups.groupOrder);
  const [members, setMembers] = useState<Record<string, Account[]>>(groups.members);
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
      <section className="pa-group-section" aria-label={t('组顺序')}>
        <h4>{t('组顺序')}<span className="pa-muted"> · {t('按从上到下决定派的先后')}</span></h4>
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

      <details className="pa-group-unsupported">
        <summary>{t('本版本没有的组设置')}</summary>
        <ul>
          <li>{t('组名编辑：组就是已安装插件的提供商；账号自己的备注名与分组标签请到「账号设置」里改。')}</li>
          <li>{t('按积分到期 / 可用余额 / 添加时间自动排序：后端没有排序规则接口，只有手动顺序。')}</li>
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
