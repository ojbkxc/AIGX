import type { Account } from './types';

/**
 * 逐个删除已选账号（批量删除）。
 *
 * AIGX 的 `batchAccounts` 只有 enable/disable/revoke 三个动作，后端**没有**批量删除
 * 接口——所以这里照 `renewSelected` 的写法：用同一个单账号删除接口逐条调用，每条都
 * 带自己的 `expected_revision`。删除不可恢复，因此：
 *   · 任何一条失败（409/404/网络）**立即停止**，不再继续删后面的；
 *   · 已确认删除的条数如实返回，未执行的条数也如实返回，不把部分成功说成全部成功；
 *   · 成功回执必须是被删账号本身（id 一致），否则视为未确认并停止。
 */
export async function deleteSelected(
  signal: AbortSignal,
  items: readonly Account[],
  remove: (account: Account) => Promise<Account>,
  onConfirmed: (id: string) => void,
): Promise<{ deleted: number; stoppedAt: string | null; unattempted: number }> {
  let deleted = 0;
  for (const item of items) {
    if (signal.aborted) break;
    try {
      const row = await remove(item);
      if (signal.aborted) break;
      // 回执必须是同一个账号的删除前视图；形状不对就停，不往下继续删。
      if (!row || row.id !== item.id) throw new Error('unconfirmed');
    } catch {
      return { deleted, stoppedAt: item.id, unattempted: items.length - deleted - 1 };
    }
    deleted += 1;
    onConfirmed(item.id);
  }
  return { deleted, stoppedAt: null, unattempted: items.length - deleted };
}
