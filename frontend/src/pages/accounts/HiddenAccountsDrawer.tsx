import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Badge from '../../components/ui/Badge';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import { listPluginInstalls } from '../../api/pluginCenter';
import { accountStatusLabel } from '../../lib/pluginStatus';
import { batchAccountName, readBatchAccountMask } from './batchAccountIdentity';
import type { Account } from './types';

/**
 * 「未显示账号」入口 + 抽屉（照 A2A `accounts-hidden-notice.tsx`）。
 *
 * A2A 把「来源插件加载中 / 未安装 / 已停用」的账号挡在列表外，并在抽屉里按原因分段、
 * 每段给计数、可就地刷新插件状态。AIGX 侧 `AccountPluginAvailability` 已经有
 * `hiddenReason` 判定（未安装 / 已停用 / 启用版本与原包不一致），这里补上入口与抽屉。
 *
 * 分段口径按 AIGX 真实能判定的原因来，不多造一档：
 *   · 未安装（`uninstalled`）
 *   · 已停用（`disabled`）
 *   · 原包不一致（`inactivePin`，插件启用了但生效版本 ≠ 账号绑定的原包）
 * A2A 的「待就绪（loading）」AIGX 没有独立的插件启动状态接口，这里的等价物是
 * 「插件状态还没读到」——那期间 `hiddenReason` 一律返回 null（未知不隐藏，fail-open），
 * 所以不单列一段，只在抽屉里说明这一点。
 */

export type HiddenAccountRow = { account: Account; reason: 'uninstalled' | 'disabled' | 'inactivePin' };

export type HiddenFilter = 'all' | 'uninstalled' | 'disabled' | 'inactivePin';

/** 分段顺序：先「都没了」的（未安装），再「能自己开回来」的（已停用），最后原包不一致。 */
export const HIDDEN_FILTERS: readonly { value: HiddenFilter; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'uninstalled', label: '未安装' },
  { value: 'disabled', label: '已停用' },
  { value: 'inactivePin', label: '原包不一致' },
];

/** 某一分段下要显示的账号（`all` 全显示）。 */
export function hiddenInFilter(row: HiddenAccountRow, filter: HiddenFilter): boolean {
  return filter === 'all' || row.reason === filter;
}

export function hiddenCounts(rows: readonly HiddenAccountRow[]): Record<HiddenFilter, number> {
  const counts: Record<HiddenFilter, number> = { all: rows.length, uninstalled: 0, disabled: 0, inactivePin: 0 };
  for (const row of rows) counts[row.reason] += 1;
  return counts;
}

/** 一条隐藏账号的原因说明（抽屉行内文案）。 */
export function hiddenReasonText(reason: HiddenAccountRow['reason'], t: (key: string) => string): string {
  if (reason === 'uninstalled') return t('来源插件已卸载');
  if (reason === 'disabled') return t('来源插件已停用');
  return t('当前启用的插件与账号绑定的原包不一致');
}

export function HiddenAccountsEntry({ hidden, onOpen }: {
  hidden: readonly HiddenAccountRow[];
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  if (!hidden.length) return null;
  return (
    <Button size="sm" variant="outline" className="pa-hidden-entry"
      title={t('查看因插件未就绪而暂未显示的账号')} onClick={onOpen}>
      {t('未显示账号')}
      <Badge tone="warning">{hidden.length}</Badge>
    </Button>
  );
}

export default function HiddenAccountsDrawer({
  hidden, open, masked, onClose, onRefreshStatus,
}: {
  hidden: readonly HiddenAccountRow[];
  open: boolean;
  masked?: boolean;
  onClose: () => void;
  /** 就地刷新插件状态（重新读一次插件安装索引；不改写任何东西）。 */
  onRefreshStatus: () => Promise<void>;
}) {
  if (!open) return null;
  return <HiddenAccountsDrawerBody hidden={hidden} masked={masked} onClose={onClose} onRefreshStatus={onRefreshStatus} />;
}

function HiddenAccountsDrawerBody({
  hidden, masked: maskProp, onClose, onRefreshStatus,
}: {
  hidden: readonly HiddenAccountRow[];
  masked?: boolean;
  onClose: () => void;
  onRefreshStatus: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const [storedMask] = useState(readBatchAccountMask);
  const masked = maskProp ?? storedMask;
  const ordinals = useMemo(() => new Map(hidden.map(({ account }, index) => [account.id, index + 1])), [hidden]);
  const [filter, setFilter] = useState<HiddenFilter>('all');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  const counts = useMemo(() => hiddenCounts(hidden), [hidden]);
  const shown = useMemo(() => hidden.filter(row => hiddenInFilter(row, filter)), [hidden, filter]);
  // 选中的分段被清空后（账号回来了）不把抽屉卡在空列表上
  useEffect(() => {
    if (filter !== 'all' && counts[filter] === 0) setFilter('all');
  }, [counts, filter]);
  const refresh = async () => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await onRefreshStatus();
    } catch {
      if (mounted.current) setFailed(true);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} size="md" title={t('未显示的账号')}>
      <p className="pa-hidden-lead">
        {t('{{providers}} 种来源插件、共 {{total}} 个账号。数据仍在，只是当前没有可用的插件来执行它们。', {
          providers: new Set(hidden.map(row => row.account.source_lock.id)).size, total: hidden.length,
        })}
      </p>
      <div className="pa-hidden-segments" role="group" aria-label={t('按未显示原因筛选')}>
        {HIDDEN_FILTERS.map(item => (
          <button key={item.value} type="button" className="pa-segment"
            aria-pressed={filter === item.value}
            disabled={!counts[item.value] && item.value !== 'all'}
            onClick={() => setFilter(item.value)}>
            {t(item.label)}
            <span className="pa-segment-count" aria-hidden>{counts[item.value]}</span>
          </button>
        ))}
      </div>
      {failed && (
        <p className="pa-usage-note" role="alert">
          {t('刷新插件状态失败，下面显示的是上一次结果；这不代表插件启动失败。')}
        </p>
      )}
      {!shown.length
        ? <p className="pa-empty-small" role="status">{t('这一类现在没有账号')}</p>
        : (
          <ul className="pa-hidden-rows">
            {shown.map(({ account, reason }) => (
              <li key={account.id} className="pa-hidden-row">
                <div className="pa-hidden-info">
                  <strong className="pa-hidden-name">{batchAccountName(account, masked, ordinals.get(account.id))}</strong>
                  <span className="pa-hidden-detail">
                    <code>{account.source_lock.id}@{account.source_lock.version}</code>
                    {' · '}{hiddenReasonText(reason, t)}
                    {' · '}{accountStatusLabel(account.status, t)}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      <p className="pa-hidden-foot">
        {t('这里只影响「显示」：插件未安装、停用或原包被替换时，账号不会被删除；恢复后会自动回到列表。插件状态读取失败时账号照常显示（未知不隐藏）。')}
      </p>
      <div className="pa-hidden-actions">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void refresh()}>
          {busy ? t('刷新中…') : t('刷新状态')}
        </Button>
        <Button size="sm" onClick={onClose}>{t('知道了')}</Button>
      </div>
    </Modal>
  );
}

/** 页面里的「未显示账号」入口 + 抽屉，自带打开状态。 */
export function HiddenAccountsNotice({ hidden, masked, onRefreshStatus }: {
  hidden: readonly HiddenAccountRow[];
  onRefreshStatus: () => Promise<void>;
  masked?: boolean;
}) {
  const [open, setOpen] = useState(false);
  // 账号全部回来之后把抽屉收起，避免停留在过期的列表上
  useEffect(() => { if (!hidden.length) setOpen(false); }, [hidden.length]);
  return (
    <>
      <HiddenAccountsEntry hidden={hidden} onOpen={() => setOpen(true)} />
      <HiddenAccountsDrawer hidden={hidden} open={open} masked={masked} onClose={() => setOpen(false)}
        onRefreshStatus={onRefreshStatus} />
    </>
  );
}

/** 抽屉里的「刷新状态」默认实现：重读一次插件安装索引，不写任何东西。 */
export async function requeryPluginInstalls(): Promise<void> {
  const controller = new AbortController();
  try {
    await listPluginInstalls(controller.signal);
  } finally {
    controller.abort();
  }
}
