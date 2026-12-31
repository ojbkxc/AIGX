import { useDailyTableView } from './useDailyTableView';
import { registryCheckinHref, registryModelReviewHref } from '../../lib/registryCheckinNavigation';
import AccountQuotaWindows from './AccountQuotaWindows';
import { readQuotaWindows } from './readQuotaWindows';
import AccountDailyUsage from './AccountDailyUsage';
import { useTranslation } from 'react-i18next';
import { createPortal } from 'react-dom';
import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Eye, EyeOff, GripVertical } from 'lucide-react';
import Badge from '../../components/ui/Badge';
import Button from '../../components/ui/Button';
import TableColumnSettings from '../../components/ui/TableColumnSettings';
import { PLUGIN_ACCOUNTS, tableColcfgKey } from '../../lib/storage-keys';
import { applyTableColumns, readTableColumns, resetTableColumns, writeTableColumns, type TableColumnItem } from '../../lib/tableColumns';
import Switch from '../../components/ui/Switch';
import PluginDetailLink from '../../components/plugins/PluginDetailLink';
import { copyText } from '../../lib/clipboard';
import { useColumnResize } from '../../components/ui/useColumnResize';
import { accountStatusLabel, dispatchReasonLabel } from '../../lib/pluginStatus';
import { AccountWindowControls, accountPageWindow, useAccountWindow } from './AccountListControls';
import ProviderIcon from './ProviderIcon';
import GroupBalanceBadge, { savedGroupBalance } from './groups/GroupBalanceBadge';
import { AccountMobileList, useAccountMobile } from './AccountMobileView';
import { matchedUsage, usageSummary } from './safeUsageReadings';
import { querySingleAccountUsage, type ProviderUsageItem } from './api';
import {
  credentialView, displayName, expiryState, formatDateTime, sourceLabel,
  type AccountStatusCounts, type ExpiryState, type ProviderAccountRow,
} from './mappers';
import { canRenew } from './renewSelected';
import { canWarm } from './warmup';
import type { Account, AccountStatus } from './types';
import { ACCOUNT_TABLE_DEFS, isAvailableColumn, unavailableReasonKey, type AccountColumnKey } from './AccountColumns';
import {
  accountColumnMinWidth, measuredActionsMinWidth, resolvedColumnWidths,
  syncTableLayoutToDom, tableLayoutStyle,
} from './accountTableLayout';
import AccountProxyCell from './cells/AccountProxyCell';
import AccountLimitsCell from './cells/AccountLimitsCell';
import './accounts.css';

const STATUS_TONE: Record<AccountStatus, 'success' | 'warning' | 'neutral' | 'danger'> = {
  active: 'success',
  pending_login: 'warning',
  disabled: 'neutral',
  revoked: 'danger',
};

/**
 * 表格列（照 A2A accounts 表的 11 列语义 `pick/order/account/proxy/connections/status/limits/expiry/usage/dailyburn/actions`，
 * 外加 AIGX 自己的 `catalog` 模型目录列；见 AccountColumns.ts）。
 *
 * AIGX 后端目前没有账号级代理字段与账号级限流快照：这两列照样渲染，
 * 但显示「—」并在 title 里说明原因——**不显示假 0**（0 会被读成「没有连接 / 没有限流」）。
 * 连接数已接真实接口：接口只列 active>0 的账号，不在列表里（或还没读到）就显示「—」+ 原因；
 * 今日消耗只采用与本地日期一致的供应商日用量回执。
 * 余额列只在本次「查询余额」返回了该账号读数时显示读数，否则同样显示「—」。
 */
export const ACCOUNT_TABLE_COLUMNS = ACCOUNT_TABLE_DEFS;

const WIDTH_LOCKED_KEYS = new Set(['pick']);
const DEFAULT_WIDTHS: Record<string, number | undefined> = Object.fromEntries(
  ACCOUNT_TABLE_DEFS.map(def => [def.key, def.width]),
);

/** 缓存自检：把旧版本拖得过窄的列按列最小宽夹回并剔除等于默认值的冗余覆盖（A2A v3.7.5 缓存自愈）。 */
export function sanitizeColumnItems(items: TableColumnItem[]): TableColumnItem[] {
  return items.map(item => {
    if (item.width == null) return item;
    const defW = DEFAULT_WIDTHS[item.key];
    const clamped = Math.max(accountColumnMinWidth(item.key), Math.round(item.width));
    if (defW != null && clamped === defW) {
      const { width: _drop, ...rest } = item;
      return rest;
    }
    return clamped === item.width ? item : { ...item, width: clamped };
  });
}

/** 表头悬停说明（照 A2A accounts-columns.ts 的 title；AIGX 缺的后端能力在这里写明原因）。 */
export const ACCOUNT_TABLE_COLUMN_NOTES: Record<string, string> = {
  order: '组内先后：拖动左侧把手，或聚焦后按上下方向键调整',
  proxy: '该账号出网走的代理。点击下拉可直接切换直连 / 代理池 / 轮询 / 自定义代理；更多选项在「设置 → 网络代理」里调整',
  connections: '此刻正在使用这个账号的请求数（含还在下发内容的流式请求）。读数来自接口，只在大于 0 时列出；没有读数时显示「—」',
  limits: '该账号的限制器规则与 RPM 策略。点击徽标查看限流明细、清除限制器规则',
  usage: '余额 / 积分读数，来自工具栏「查询余额」的结果；未查询或后端未返回时不显示数字',
  dailyburn: '供应商报告的当日已用量，不是 AIGX 扣费。',
};

const columnKey = tableColcfgKey('plugin-provider-accounts');
const columnDefs = ACCOUNT_TABLE_DEFS;
type ColumnKey = AccountColumnKey;

export type RowActionHandlers = {
  onLogin: (account: Account) => void;
  onRenew: (account: Account) => void;
  onRevoke: (account: Account) => void;
  /** 物理删除（不可恢复）：由页面弹确认框后再调删除接口。 */
  onDelete: (account: Account) => void;
  onCancelLogin: (account: Account) => void;
  onToggleStatus: (account: Account, nextEnabled: boolean) => void;
  onSettings: (account: Account) => void;
  onLinkCatalog?: (account: Account) => void;
  onTogglePick: (accountId: string, next: boolean) => void;
  onMove: (accountId: string, delta: -1 | 1) => void;
  onDropAt?: (sourceId: string, targetId: string, after: boolean) => void;
  onPickPage?: (ids: string[], next: boolean) => void;
  onPickVisible?: (next: boolean) => void;
  onToggleGroup: (provider: string) => void;
  onGroupBatch?: (provider: string) => void;
  /** 失败重查：重新读取该账号的服务端状态（不改写）。 */
  onRequery: (account: Account) => void;
  /** A2A ⋯ 菜单：刷新 Token（POST /{id}/refresh，与 renew 同一流程）。 */
  onWarmup?: (account: Account) => void;
  onRefreshToken?: (account: Account) => void;
  /** A2A ⋯ 菜单：导出账号文件（POST /export-files，含凭据）。 */
  onExport?: (account: Account) => void;
  /** A2A ⋯ 菜单：查看 / 复制凭据（POST /{id}/reveal-credentials）。 */
  onReveal?: (account: Account) => void;
  /** 「复制账号 ID」结果通知。 */
  onCopyId?: (account: Account, ok: boolean) => void;
  /** 批量刷新临期令牌（工具栏按钮用；菜单里逐账号刷新走 onRefreshToken）。 */
  refreshAvailable?: boolean;
  onSaveProxy?: (account: Account, proxy: import('./configTypes').AccountProxyConfig | null) => Promise<void>;
  onClearLimits?: (account: Account, remainingRules: import('./configTypes').AccountLimiterRule[]) => Promise<void>;
  deleteAvailable?: boolean;
};

/**
 * 行尾「⋯」更多操作菜单（照 A2A MoreMenu）：启用/停用、复制账号 ID、重新读取、
 * 刷新 Token、导出账号、查看凭据、删除账号。后端未提供的项禁用并标原因（不假成功）。
 */
type MoreMenuExtraItem = {
  key: string;
  label: string;
  onRun: () => void;
  disabled?: boolean;
  danger?: boolean;
  title?: string;
};

function AccountMoreMenu({ account, pending, on, onCopyId, moveToFront, extraItems = [] }: {
  account: Account;
  pending: boolean;
  on: RowActionHandlers;
  onCopyId: () => void;
  moveToFront?: () => void;
  extraItems?: MoreMenuExtraItem[];
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();
  // The table's scrollport must not clip the last row's menu. Anchor its portal
  // to the same button on resize/scroll, flipping above when there is more room.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const menu = menuRef.current;
      const anchor = rootRef.current?.getBoundingClientRect();
      if (!menu || !anchor) return;
      const gap = 4, edge = 8;
      const below = Math.max(0, window.innerHeight - anchor.bottom - gap - edge);
      const above = Math.max(0, anchor.top - gap - edge);
      const up = menu.scrollHeight > below && above > below;
      menu.style.maxHeight = Math.max(1, (up ? above : below)) + 'px';
      const rect = menu.getBoundingClientRect();
      menu.style.top = Math.max(edge, up ? anchor.top - gap - rect.height : anchor.bottom + gap) + 'px';
      menu.style.left = Math.max(edge, Math.min(window.innerWidth - edge - rect.width, anchor.right - rect.width)) + 'px';
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);
  const enabled = account.status === 'active';
  const toggleable = account.status === 'active' || account.status === 'disabled';
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => { if (!rootRef.current?.contains(event.target as Node) && !menuRef.current?.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && (menuRef.current?.contains(document.activeElement) || rootRef.current?.contains(document.activeElement))) {
        event.preventDefault();
        setOpen(false);
        rootRef.current?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')?.focus();
      }
    };
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({preventScroll:true});
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey); };
  }, [open]);
  const close = (run: () => void) => { setOpen(false); run(); };
  const refreshReady = on.refreshAvailable !== false && Boolean(on.onRefreshToken);
  const deleteReady = on.deleteAvailable !== false && Boolean(on.onDelete);
  return (
    <div className="pa-more" ref={rootRef}>
      <Button size="xs" variant="outline" title={t('更多操作')} aria-label={t('更多操作')} aria-haspopup="menu" aria-controls={open ? menuId : undefined} aria-expanded={open}
        disabled={pending} onClick={() => setOpen(value => !value)}>⋯</Button>
      {open && createPortal(
        <div id={menuId} ref={menuRef} className="pa-more-menu" role="menu" aria-label={t('更多操作')}
          onKeyDown={event => {
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
            const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
            if (!items.length) return;
            event.preventDefault();
            const index = items.indexOf(document.activeElement as HTMLButtonElement);
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
              : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
            items[next].focus();
          }}>
          {extraItems.map(item => (
            <button key={item.key} type="button" role="menuitem"
              className={item.danger ? 'pa-more-item pa-more-danger' : 'pa-more-item'}
              disabled={item.disabled} title={item.title}
              onClick={() => close(item.onRun)}>
              {item.label}
            </button>
          ))}
          {extraItems.length > 0 && <div className="pa-more-sep" role="separator" />}
          <button type="button" role="menuitem" className="pa-more-item"
            disabled={pending || !toggleable}
            title={toggleable
              ? (enabled ? t('禁用（不参与转发）') : t('启用'))
              : t('当前状态不支持开关（待登录 / 已撤销请在操作列处理）')}
            onClick={() => close(() => on.onToggleStatus(account, !enabled))}>
            {enabled ? t('禁用') : t('启用')}
          </button>
          {on.onDropAt && <button type="button" role="menuitem" className="pa-more-item"
            disabled={pending || !moveToFront} onClick={() => moveToFront && close(moveToFront)}>{t('移至组首')}</button>}
          <button type="button" role="menuitem" className="pa-more-item"
            title={t('把该账号 ID 复制到剪贴板')}
            onClick={() => close(onCopyId)}>
            {t('复制账号 ID')}
          </button>
          <button type="button" role="menuitem" className="pa-more-item"
            disabled={!refreshReady || !canRenew(account) || pending}
            title={refreshReady
              ? canRenew(account) ? t('逐个刷新 Token（未到期也会尝试），不改其他配置') : t('仅可刷新已有凭据且没有待处理登录的启用账号。')
              : `${t('不可用')}：${t('刷新 Token 接口尚未提供（A2A: runAccountAction refresh）')}`}
            onClick={() => close(() => on.onRefreshToken?.(account))}>
            {t('刷新 Token')}
          </button>
          {on.onWarmup && <button type="button" role="menuitem" className="pa-more-item"
            disabled={pending || !canWarm(account)} onClick={() => close(() => on.onWarmup?.(account))}>
            {t('账号预热')}
          </button>}
          <button type="button" role="menuitem" className="pa-more-item"
            disabled={!on.onReveal || pending}
            title={t('查看 / 复制该账号保存在服务端的凭据（需二次确认）')}
            onClick={() => close(() => on.onReveal?.(account))}>
            {t('查看凭据')}
          </button>
          <button type="button" role="menuitem" className="pa-more-item"
            disabled={!on.onExport || pending}
            title={t('导出该账号文件（含凭据，需二次确认）')}
            onClick={() => close(() => on.onExport?.(account))}>
            {t('导出账号')}
          </button>
          <div className="pa-more-sep" role="separator" />
          <button type="button" role="menuitem" className="pa-more-item pa-more-danger"
            disabled={!deleteReady || pending}
            title={deleteReady
              ? t('删除这条账号记录（包括其登录态），此操作不可恢复')
              : `${t('不可用')}：${t('删除账号接口尚未提供（A2A: DELETE /api/accounts/:id）')}`}
            onClick={() => close(() => on.onDelete?.(account))}>
            {t('删除')}
          </button>
          <div className="pa-more-sep" role="separator" />
          <div className="pa-more-detail">
            <PluginDetailLink lock={account.source_lock} />
          </div>
        </div>, document.body
      )}
    </div>
  );
}

function expiryText(t: ReturnType<typeof useTranslation>['t'], expiry: ExpiryState): string {
  if (expiry.kind === 'none') return t('未设置');
  if (expiry.kind === 'expired') return t('已过期 {{days}} 天', { days: expiry.days });
  if (expiry.kind === 'soon') return t('{{days}} 天内到期', { days: expiry.days });
  return t('{{days}} 天后到期', { days: expiry.days });
}

function AccountTableRow({
  account, rank, groupSize, pending, locale, on, selected, loginPanel, columns, usageRow, usageQueried,
  connections, connectionsNote, groupHead, namesHidden, maskOrdinal, compact = false, sorted = false, onRead,
}: {
  account: Account;
  compact?: boolean;
  sorted?: boolean;
  onRead: (account: Account, row: ProviderUsageItem) => void;
  namesHidden: boolean;
  maskOrdinal?: number;
  groupHead?: string;
  rank: number;
  groupSize: number;
  pending: boolean;
  locale: string;
  on: RowActionHandlers;
  selected: boolean;
  loginPanel: JSX.Element | null;
  columns: ReturnType<typeof applyTableColumns>;
  /** 本次「查询余额」返回的、已按账号匹配过的读数（没有就是 undefined）。 */
  usageRow?: ProviderUsageItem;
  usageQueried: boolean;
  /** 账号级活跃连接数；接口没列出该账号（或还没读到）就是 undefined —— 显示「—」而不是 0。 */
  connections?: number;
  /** 连接数格子的悬停说明（读到/没读到/读取失败各一句）。 */
  connectionsNote: string;
}) {
  const { t } = useTranslation();
  const now = Date.now();
  // This display preference never changes the account behind row actions.
  // A package name is shared by every login for that plugin; it is not an account identity.
  const primary = displayName(account);
  const rowName = namesHidden ? `•••• · #${maskOrdinal ?? rank}` : primary;
  const profile = account.display_profile;
  const email = profile?.email && profile.email !== primary ? profile.email : undefined;
  const secondary = [profile?.nickname, profile?.name].find(value => value && value !== primary && value !== email);
  const binding = [account.channel_id, account.provider, `${t('租户')} ${account.tenant_id}`].filter(Boolean).join(' · ');
  const identityTitle = namesHidden ? undefined : [
    primary, email, secondary, account.group ? `${t('分组')}：${account.group}` : undefined,
    account.id, binding, sourceLabel(account.source_lock),
    `${t('最近更新')}：${formatDateTime(account.updated_at_ms, locale)}`,
  ].filter(Boolean).join('\n');
  const view = credentialView(account.credential, now);
  const expiry = view.kind === 'present'
    ? view.expiry
    : expiryState(account.credential.expires_at_ms, now);
  const [expanded, setExpanded] = useState(false);
  const sessionPending = account.login_session?.phase === 'pending';
  const enabled = account.status === 'active';
  const statusToggleable = account.status === 'active' || account.status === 'disabled';
  const request = useRef<AbortController | null>(null);
  const [queryState, setQueryState] = useState<'idle' | 'loading' | 'error'>('idle');
  useEffect(() => () => { request.current?.abort(); }, []);
  const query = async () => {
    if (request.current || pending || !enabled || !account.credential.present || !account.dispatch?.eligible || expiry.kind === 'expired') return;
    const controller = new AbortController();
    request.current = controller;
    setQueryState('loading');
    try {
      const result = await querySingleAccountUsage(controller.signal, account.id);
      if (controller.signal.aborted) return;
      if (!matchedUsage([account], [result]).length) throw new Error('Unexpected account');
      onRead(account, result);
      setQueryState('idle');
    } catch {
      if (!controller.signal.aborted) setQueryState('error');
    } finally {
      if (request.current === controller) request.current = null;
    }
  };
  const receipt = usageRow;
  const usageReading = receipt ? usageSummary(receipt, t) : null;
  const windows = receipt?.supported ? readQuotaWindows(receipt.usage?.windows) : [];
  const usageEmptyTitle = usageQueried
    ? t('本次「查询余额」没有返回该账号的读数')
    : t('尚未查询余额，点击工具栏「查询余额」');
  const connectionsTitle = connections === undefined
    ? connectionsNote
    : t('{{n}} 个请求正在使用该账号（含还在下发内容的流式请求）', { n: connections });
  const pointer = useRef<{ id: number; x: number; y: number } | null>(null);
  const dragOverRow = useRef<HTMLTableRowElement | null>(null);
  const clearDragOver = () => {
    if (dragOverRow.current) {
      delete dragOverRow.current.dataset.dragOver;
      delete dragOverRow.current.dataset.dragEdge;
      dragOverRow.current = null;
    }
  };
  const cells: Record<ColumnKey, React.ReactNode> = {
    pick: <>
          <input
            type="checkbox"
            checked={selected}
            disabled={pending}
            aria-label={t('选择 {{name}}', { name: rowName })}
            onChange={event => on.onTogglePick(account.id, event.target.checked)}
          />
    </>,
    order: <>
          {on.onDropAt && !sorted && <button type="button" className="pa-icon-btn pa-drag-grip"
            disabled={pending || groupSize < 2} title={t('拖动调整顺序（或聚焦后按上下方向键）')}
            aria-label={t('拖动调整顺序（或聚焦后按上下方向键）')}
            onKeyDown={event => {
              if ((event.key === 'ArrowUp' && rank > 1) || (event.key === 'ArrowDown' && rank < groupSize)) {
                event.preventDefault();
                on.onMove(account.id, event.key === 'ArrowUp' ? -1 : 1);
              }
              if (event.key === 'Escape') { pointer.current = null; clearDragOver(); }
            }}
            onPointerDown={event => {
              if (!event.isPrimary || event.button !== 0) return;
              pointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={event => {
              const start = pointer.current;
              if (!start || start.id !== event.pointerId) return;
              if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 4) { clearDragOver(); return; }
              const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLTableRowElement>('tr[data-account-id]');
              if (!target?.dataset.accountId || target.dataset.accountId === account.id ||
                  target.dataset.provider !== account.provider ||
                  target.closest('table') !== event.currentTarget.closest('table')) {
                clearDragOver();
                return;
              }
              if (dragOverRow.current && dragOverRow.current !== target) clearDragOver();
              const box = target.getBoundingClientRect();
              target.dataset.dragOver = 'true';
              target.dataset.dragEdge = event.clientY >= box.top + box.height / 2 ? 'after' : 'before';
              dragOverRow.current = target;
            }}
            onPointerCancel={() => { pointer.current = null; clearDragOver(); }}
            onLostPointerCapture={() => { pointer.current = null; clearDragOver(); }}
            onPointerUp={event => {
              const start = pointer.current;
              pointer.current = null;
              clearDragOver();
              if (!start || start.id !== event.pointerId || Math.hypot(event.clientX - start.x, event.clientY - start.y) < 4) return;
              const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLTableRowElement>('tr[data-account-id]');
              if (!target?.dataset.accountId || target.dataset.provider !== account.provider ||
                  target.closest('table') !== event.currentTarget.closest('table')) return;
              const box = target.getBoundingClientRect();
              on.onDropAt?.(account.id, target.dataset.accountId, event.clientY >= box.top + box.height / 2);
            }}><GripVertical size={14} aria-hidden /></button>}

          <span className="pa-rank" title={t('组内第 {{rank}} / {{size}} 个', { rank, size: groupSize })}>#{rank}</span>
          <span className="pa-order-btns">
            <button type="button" className="pa-icon-btn" disabled={sorted || pending || rank <= 1}
              aria-label={t('上移 {{name}}', { name: rowName })}
              onClick={() => on.onMove(account.id, -1)}>
              <ArrowUp size={13} aria-hidden />
            </button>
            <button type="button" className="pa-icon-btn" disabled={sorted || pending || rank >= groupSize}
              aria-label={t('下移 {{name}}', { name: rowName })}
              onClick={() => on.onMove(account.id, 1)}>
              <ArrowDown size={13} aria-hidden />
            </button>
          </span>
    </>,
    account: <>
          <div className="pa-acct">
            <strong className="pa-acct-name" title={identityTitle}>{rowName}</strong>
            {!namesHidden && email && <span className="pa-acct-sub" title={email}>{email}</span>}
            {!namesHidden && secondary && <span className="pa-acct-sub" title={secondary}>{secondary}</span>}
            {!namesHidden && !profile && <span className="pa-acct-sub" title={sourceLabel(account.source_lock)}>{sourceLabel(account.source_lock)}</span>}
            {!namesHidden && account.group && <Badge tone="neutral">{t('分组')}：{account.group}</Badge>}
            {!namesHidden && !profile && primary !== account.id && <code className="pa-row-id" title={account.id}>{account.id}</code>}
            <Link className="pa-link" to={registryCheckinHref(account)}>{t('查看签到详情')}</Link>
          </div>
    </>,
    status: <>
          <div className="pa-status-cell">
            <Switch
              checked={enabled}
              disabled={pending || !statusToggleable}
              ariaLabel={`${enabled ? t('停用') : t('启用')} ${rowName}`}
              title={enabled
                ? t('已启用，点击停用（取消新派发资格，可再启用）')
                : account.status === 'disabled'
                  ? t('已停用，点击启用')
                  : t('当前状态不支持开关（待登录 / 已撤销请在操作列处理）')}
              onChange={next => on.onToggleStatus(account, next)}
            />
            <Badge tone={STATUS_TONE[account.status]}>{accountStatusLabel(account.status, t)}</Badge>
            {account.latest_auth_session_failure && <Badge tone="warning">{account.latest_auth_session_failure === 'renewal'
              ? t('最近续期会话失败') : t('最近登录会话失败')}</Badge>}
            <span className={`pa-dispatch pa-dispatch-${account.dispatch.eligible ? 'ok' : 'blocked'}`}>
              {dispatchReasonLabel(account.dispatch.reason, t)}
            </span>
          </div>
    </>,
    expiry: <>
          {view.kind === 'absent'
            ? <span className="pa-muted" title={t('尚未保存服务端凭据')}>{t('未保存凭据')}</span>
            : (
              <span title={account.credential.expires_at_ms
                ? `${expiryText(t, expiry)}（${formatDateTime(account.credential.expires_at_ms, locale)}）`
                : expiryText(t, expiry)}>
                {expiryText(t, expiry)}
                {expiry.kind !== 'none' && account.credential.expires_at_ms != null &&
                  <small className="pa-acct-sub">{formatDateTime(account.credential.expires_at_ms, locale)}</small>}
              </span>
            )}
    </>,
    catalog: <>
          {account.pre_enroll_account_id
            ? <Link className="pa-link" to={registryModelReviewHref(account, account.pre_enroll_account_id)}>{t('查看审核模型')}</Link>
            : on.onLinkCatalog && account.status !== 'revoked' && !sessionPending
              ? <Button size="xs" variant="ghost" title={t('创建并关联模型目录')} disabled={pending} onClick={() => on.onLinkCatalog?.(account)}>{t('未关联')}</Button>
              : <span className="pa-muted">{t('未关联')}</span>}
          {!account.pre_enroll_account_id && <Link className="pa-link" to={registryModelReviewHref(account)}>{t('查看模型管理')}</Link>}
    </>,
    proxy: <AccountProxyCell account={account} disabled={pending} onChangeProxy={async (target, proxy) => { await on.onSaveProxy?.(target, proxy); }} />,
    connections: connections === undefined || connections === null
      ? <span className="pa-muted" title={connectionsTitle}>{t('—')}</span>
      : <span className="pa-conn-count" title={connectionsTitle}>{connections}</span>,
    limits: <AccountLimitsCell account={account} disabled={pending} onClearLimits={on.onClearLimits ? async rules => { await on.onClearLimits?.(account, rules); } : undefined} />,
    dailyburn: <AccountDailyUsage account={account} row={receipt} />,
    usage: usageReading
      ? <><span className="pa-usage-reading" title={usageReading}>{usageReading}</span>
        {windows.length > 0 && <details className="pa-row-quota-details"><summary>{t('明细')}</summary>
          <AccountQuotaWindows rows={windows} />
        </details>}</>
      : <span className="pa-muted" title={usageEmptyTitle}>{t('—')}</span>,
    actions: <>
          <div className="pa-row-actions">
            {queryState === 'error' && <span role="alert">{t('查询失败')}</span>}
            {enabled && account.credential.present && account.dispatch?.eligible && expiry.kind !== 'expired' &&
              <Button size="xs" variant="outline" disabled={pending || queryState === 'loading'}
                aria-label={t('查询该账号余额')} title={t('查询该账号余额')}
                aria-busy={queryState === 'loading'} onClick={() => { void query(); }}>{t('余额')}</Button>}
            <Button size="xs" variant="outline" disabled={pending} onClick={() => on.onSettings(account)}>{t('设置')}</Button>
            <AccountMoreMenu moveToFront={!sorted && groupHead && groupHead !== account.id && on.onDropAt
              ? () => on.onDropAt?.(account.id, groupHead, false) : undefined} account={account} pending={pending} on={on}
              onCopyId={() => { void copyText(account.id).then(ok => on.onCopyId?.(account, ok)); }}
              extraItems={[
                ...(!sessionPending && account.status !== 'revoked'
                  ? [{ key: 'login', label: t('登录'), onRun: () => on.onLogin(account), disabled: pending }] : []),
                ...(sessionPending
                  ? [{ key: 'cancel-login', label: t('取消登录'), onRun: () => on.onCancelLogin(account), disabled: pending }] : []),
                ...(enabled
                  ? [{ key: 'renew', label: t('续期'), onRun: () => on.onRenew(account), disabled: pending }] : []),
                { key: 'requery', label: t('重查'), onRun: () => on.onRequery(account), disabled: pending, title: t('重新读取该账号的服务端状态，不改写') },
                { key: 'detail', label: expanded ? t('收起详情') : t('详情'), onRun: () => setExpanded(value => !value) },
                ...(account.status !== 'revoked'
                  ? [{ key: 'revoke', label: t('撤销'), onRun: () => on.onRevoke(account), disabled: pending, danger: true }] : []),
              ]} />
          </div>
    </>,
  };
  const detail = expanded ? (<dl className="pa-row-detail">
              <div><dt>{t('修订号与代次')}</dt><dd>{account.revision} / {account.generation}</dd></div>
              <div><dt>{t('原包摘要 SHA-256')}</dt><dd><code>{account.source_lock.archive_sha256}</code></dd></div>
              <div><dt>{t('创建时间')}</dt><dd>{formatDateTime(account.created_at_ms, locale)}</dd></div>
              <div><dt>{t('最近更新')}</dt><dd>{formatDateTime(account.updated_at_ms, locale)}</dd></div>
            </dl>) : null;
  if (compact) return <article className="pa-row pa-mobile-card" data-account-id={account.id}
    data-provider={account.provider} aria-label={rowName}>
    <div className="pa-mobile-card-head">
      {cells.account}
      <div className="pa-mobile-card-order">{cells.pick}{cells.order}</div>
    </div>
    {cells.status}
    <dl className="pa-mobile-facts">
      <div><dt>{t('有效期')}</dt><dd>{cells.expiry}</dd></div>
      <div><dt>{t('连接数')}</dt><dd>{cells.connections}</dd></div>
      <div><dt>{t('代理')}</dt><dd>{cells.proxy}</dd></div>
      <div><dt>{t('限流')}</dt><dd>{cells.limits}</dd></div>
      <div><dt>{t('余额')}</dt><dd>{cells.usage}</dd></div>
      <div><dt>{t('今日消耗')}</dt><dd>{cells.dailyburn}</dd></div>
      <div><dt>{t('模型目录')}</dt><dd>{cells.catalog}</dd></div>
    </dl>
    {cells.actions}{loginPanel}{detail}
  </article>;
  return (
    <>
      <tr className="pa-row" data-account-id={account.id} data-provider={account.provider} aria-selected={selected || undefined}>
        {columns.map(column => <td key={column.key} className={`cell-${column.key}`} style={{ textAlign: column.align }}>
          {cells[column.key as ColumnKey]}
        </td>)}
      </tr>
      {loginPanel && (
        <tr className="pa-login-row">
          <td colSpan={columns.length}>{loginPanel}</td>
        </tr>
      )}
      {expanded && (
        <tr className="pa-detail-row">
          <td colSpan={columns.length}>
            {detail}
          </td>
        </tr>
      )}
    </>
  );
}

export default function AccountTable({
  rows, orderedRows = rows, windowScope = '', counts, pending, locale, handlers, loginPanelFor, unsupported, selected, collapsed,
  usageRows = [], balanceSnapshotRows = [], balanceSnapshotAt = null, usageQueried = false, connections, connectionsError, onMaskChange, maskOrdinals,
}: {
  rows: ProviderAccountRow<Account>[];
  orderedRows?: ProviderAccountRow<Account>[];
  windowScope?: string;
  counts: AccountStatusCounts;
  pending: boolean;
  locale: string;
  handlers: RowActionHandlers;
  loginPanelFor: (account: Account) => JSX.Element | null;
  unsupported: Set<string>;
  selected: ReadonlySet<string>;
  collapsed: ReadonlySet<string>;
  /** 工具栏「查询余额」返回的、已按账号匹配过的读数（没有查询或后端不支持时为空）。 */
  usageRows?: readonly ProviderUsageItem[];
  balanceSnapshotRows?: readonly ProviderUsageItem[];
  balanceSnapshotAt?: number | null;
  /** 是否已经完成过一次「查询余额」（后端返回 supported）：区分「未查询」与「查了但没这个账号」。 */
  usageQueried?: boolean;
  /** 账号级活跃连接数读数（接口只列 active>0 的账号；`null` = 还没读到）。 */
  connections?: ReadonlyMap<string, number> | null;
  /** 连接数读取失败的 HTTP 状态（用于 title 说明原因，不伪造 0）。 */
  connectionsError?: number;
  onMaskChange?: (hidden: boolean) => void;
  maskOrdinals?: ReadonlyMap<string, number>;
}) {
  const { t } = useTranslation();
  const balances = useMemo(() => new Map(rows.map(row => [row.provider, savedGroupBalance(row.accounts, balanceSnapshotRows, balanceSnapshotAt)])), [rows, balanceSnapshotRows, balanceSnapshotAt]);
  const groupBalance = (provider: string) => {
    const value = balances.get(provider);
    return value ? <GroupBalanceBadge balance={value} snapshot /> : null;
  };
  const usageByAccount = useMemo(() => new Map(usageRows.map(row => [row.account_id, row])), [usageRows]);
  // 读不到（尚未返回 / 请求失败）时整列都说「没有读数」，绝不把未知渲染成 0。
  const connectionsNote = connectionsError !== undefined
    ? t('连接数读取失败（HTTP {{status}}），未显示读数', { status: connectionsError })
    : t('暂无活跃连接数读数');
  const ranks = useMemo(() => new Map(orderedRows.flatMap(group => group.accounts.map((account, index) =>
    [account.id, { rank: index + 1, size: group.accounts.length, first: group.accounts[0]?.id }] as const))), [orderedRows]);
  const [columnState, setColumnState] = useState(() => {
    const initial = readTableColumns(columnKey, columnDefs);
    return { ...initial, items: sanitizeColumnItems(initial.items) };
  });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [namesHidden, setNamesHidden] = useState(() => {
    try { return localStorage.getItem(PLUGIN_ACCOUNTS.MASK_LIST_NAMES) === '1'; } catch { return true; }
  });
  useEffect(() => { onMaskChange?.(namesHidden); }, [onMaskChange, namesHidden]);
  const maskLabel = namesHidden ? t('显示列表账号名') : t('隐藏列表账号名');
  const maskToggle = <button className="pa-icon-btn" type="button" aria-label={maskLabel} aria-pressed={namesHidden}
    title={maskLabel} onClick={() => {
      const next = !namesHidden;
      setNamesHidden(next);
      try { localStorage.setItem(PLUGIN_ACCOUNTS.MASK_LIST_NAMES, next ? '1' : '0'); } catch { /* For this view only. */ }
    }}>
    {namesHidden ? <EyeOff size={15} aria-hidden /> : <Eye size={15} aria-hidden />}
  </button>;
  const anchorRef = useRef<HTMLDivElement>(null);
  const mobile = useAccountMobile();
  const displayTotal = rows.reduce((n, group) => n + (collapsed.has(group.provider) ? 0 : group.accounts.length), 0);
  const columns = applyTableColumns(columnState, columnDefs);
  const daily = useDailyTableView(rows, usageByAccount, mobile || columns.some(c => c.key === 'dailyburn'));
  const pageScope = JSON.stringify([windowScope, daily.activeUnit]);
  const win = useAccountWindow(pageScope, displayTotal);
  const mobileStep = 25;
  const [mobileCursor, setMobileCursor] = useState({ scope: pageScope, count: mobileStep });
  const mobileLimit = mobileCursor.scope === pageScope ? mobileCursor.count : mobileStep;
  const mobileShown = Math.min(displayTotal, mobileLimit);
  const pageRows = mobile
    ? accountPageWindow(daily.groups, collapsed, 0, mobileShown)
    : accountPageWindow(daily.groups, collapsed, win.offset, win.end);
  const matched = pageRows.flatMap(group => collapsed.has(group.provider) ? [] : group.pageMembers);
  const pickCount = matched.reduce((n, account) => n + Number(selected.has(account.id)), 0);
  const unavailableMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const def of columnDefs) {
      const reason = unavailableReasonKey(def.key);
      if (reason && !isAvailableColumn(def.key)) map.set(def.key, reason);
    }
    return map;
  }, []);
  const changeColumns = (items: TableColumnItem[], persist: boolean) => {
    const next = { ...columnState, items };
    setColumnState(next);
    if (persist) writeTableColumns(columnKey, next);
  };
  /** A2A 列宽拖拽：表头把手拖动改列宽，双击还原；存进列设置（width 覆盖）。 */
  const tableRef = useRef<HTMLTableElement | null>(null);
  const scrollWrapRef = useRef<HTMLDivElement | null>(null);
  const [tableContainerWidth, setTableContainerWidth] = useState(0);
  const widthOverrides = useMemo(
    () => Object.fromEntries(columnState.items.filter(item => item.width != null).map(item => [item.key, item.width as number])),
    [columnState.items],
  );
  const visibleKeys = useMemo(() => columns.map(col => col.key), [columns]);
  const visibleKeysRef = useRef(visibleKeys);
  visibleKeysRef.current = visibleKeys;

  // 容器宽变化（切页显隐 / 侧栏折叠 / 窗口缩放）时刷新表格铺满布局（A2A v3.7.5 ResizeObserver 增量）
  useEffect(() => {
    const host = scrollWrapRef.current;
    if (!host || mobile) return;
    const update = () => {
      const next = Math.round(host.clientWidth || 0);
      setTableContainerWidth(prev => (prev === next ? prev : next));
    };
    update();
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(update);
      observer.observe(host);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [mobile]);

  const minWidthOf = useMemo(() => {
    return (key: string) => key === 'actions' ? measuredActionsMinWidth(tableRef.current) : accountColumnMinWidth(key);
  }, []);
  const lastDraggedKeyRef = useRef('');
  const onLiveLayout = useMemo(() => {
    return (table: HTMLTableElement | null, nextOverrides: Record<string, number>, lastDraggedKey: string) => {
      lastDraggedKeyRef.current = lastDraggedKey;
      const containerW = scrollWrapRef.current?.clientWidth ?? tableContainerWidth;
      syncTableLayoutToDom(table, visibleKeysRef.current, nextOverrides, DEFAULT_WIDTHS, containerW, lastDraggedKey);
    };
  }, [tableContainerWidth]);

  const colResize = useColumnResize({
    widths: widthOverrides,
    setWidths: next => {
      changeColumns(sanitizeColumnItems(columnState.items.map(item => {
        const w = next[item.key];
        const defW = columnDefs.find(def => def.key === item.key)?.width;
        if (w == null || (defW != null && w === defW)) {
          const { width: _drop, ...rest } = item;
          return rest;
        }
        return { ...item, width: w };
      })), true);
    },
    defaultWidths: DEFAULT_WIDTHS,
    lockedKeys: WIDTH_LOCKED_KEYS,
    minWidthOf,
    onLiveLayout,
    onCommit: () => { /* 落盘已在 setWidths 内做 */ },
  });
  const resolvedWidths = resolvedColumnWidths(
    visibleKeys, widthOverrides, DEFAULT_WIDTHS, tableContainerWidth, lastDraggedKeyRef.current,
  );
  return (
    <div className="pa-table-wrap">
      <p className="pa-counts" role="status">
        {t('共 {{total}} 个账号', { total: counts.all })}
        {counts.all !== ranks.size && <span> · {t('已加载')} {ranks.size}</span>}
        <span> · {t('已授权')} {counts.active}</span>
        <span> · {t('待登录')} {counts.pending_login}</span>
        <span> · {t('已停用')} {counts.disabled}</span>
        <span> · {t('已撤销')} {counts.revoked}</span>
      </p>
      {!!daily.units.length && <label>{t('组内今日用量降序')} <select className="form-input pa-pager-select"
        value={daily.activeUnit} onChange={event => daily.setUnit(event.target.value)}>
        <option value="">{t('原有顺序')}</option>
        {daily.units.map(unit => <option key={unit} value={unit}>{unit}</option>)}
      </select></label>}
      {mobile && maskToggle}
      {mobile ? <AccountMobileList groups={pageRows} collapsed={collapsed} pending={pending} unsupported={unsupported}
        totalFor={provider => orderedRows.find(group => group.provider === provider)?.accounts.length ?? 0}
        groupBalance={groupBalance} toggle={handlers.onToggleGroup} onGroupBatch={handlers.onGroupBatch}
        shownCount={mobileShown}
        totalCount={displayTotal}
        onLoadMore={() => setMobileCursor({ scope: pageScope, count: mobileLimit + mobileStep })}
        renderAccount={account => <AccountTableRow key={JSON.stringify([account.tenant_id, account.provider, account.id, account.generation, account.revision])} compact namesHidden={namesHidden} maskOrdinal={maskOrdinals?.get(account.id)}
          account={account} rank={ranks.get(account.id)?.rank ?? 1} groupHead={ranks.get(account.id)?.first} groupSize={ranks.get(account.id)?.size ?? 1}
          pending={pending} locale={locale} on={handlers} selected={selected.has(account.id)}
          loginPanel={loginPanelFor(account)} columns={columns}
          onRead={daily.save} sorted={!!daily.activeUnit} usageRow={daily.receipt(account)} usageQueried={usageQueried}
          connections={connections?.get(account.id)} connectionsNote={connectionsNote} />} /> : <>
      <div ref={anchorRef} style={{ position: 'relative', display: 'inline-block' }}>
        <Button size="sm" variant="outline" aria-expanded={settingsOpen} onClick={() => setSettingsOpen(open => !open)}>{t('列设置')}</Button>
        <TableColumnSettings open={settingsOpen} onClose={() => setSettingsOpen(false)} defs={columnDefs}
          items={columnState.items} onChange={changeColumns} onReset={() => setColumnState(resetTableColumns(columnKey, columnDefs))}
          anchorRef={anchorRef} unavailable={unavailableMap} />
      </div>
      <div className="pa-scroll" ref={scrollWrapRef}>
        <table ref={tableRef} className="pa-table" style={tableLayoutStyle(visibleKeys, widthOverrides, DEFAULT_WIDTHS, tableContainerWidth)}>
          <colgroup>
            {columns.map(column => <col data-col-key={column.key} data-col={column.key} key={column.key}
              style={resolvedWidths[column.key] !== undefined ? { width: `${resolvedWidths[column.key]}px` } : undefined} />)}
          </colgroup>
          <thead>
            <tr>
              {columns.map(column => {
                const def = columnDefs.find(item => item.key === column.key);
                const reason = unavailableMap.get(column.key);
                const note = ACCOUNT_TABLE_COLUMN_NOTES[column.key];
                const resizable = column.key !== 'pick';
                const minFloor = resizable ? accountColumnMinWidth(column.key) : (def?.width ?? 0);
                const grip = resizable ? colResize.gripProps(column.key, {
                  isLast: false, locked: false, defaultWidth: def?.width,
                }) : {};
                return (
                <th key={column.key} data-col={column.key} scope="col"
                  title={note ? t(note) : (reason ? `${t('不可用')}：${t(reason)}` : undefined)}
                  style={{ textAlign: column.align }}>
                  {column.key === 'pick' && (handlers.onPickPage || handlers.onPickVisible) ? <input type="checkbox"
                    aria-label={t('选择本页账号')} disabled={pending || !matched.length}
                    checked={matched.length > 0 && pickCount === matched.length}
                    ref={node => { if (node) node.indeterminate = pickCount > 0 && pickCount < matched.length; }}
                    onChange={event => {
                      const next = event.target.checked;
                      if (handlers.onPickPage) handlers.onPickPage(matched.map(a => a.id), next);
                      else matched.forEach(a => { if (selected.has(a.id) !== next) handlers.onTogglePick(a.id, next); });
                    }} />
                    : t(def?.label ?? column.key)}
                  {column.key === 'account' && maskToggle}
                  {resizable && (
                    <span className="pa-col-grip" role="separator" tabIndex={0} aria-orientation="vertical"
                      aria-label={t(def?.label ?? column.key)} aria-valuemin={minFloor} aria-valuemax={4096}
                      aria-valuenow={colResize.effectiveWidth(column.key) ?? def?.width}
                      onKeyDown={event => {
                        if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return;
                        event.preventDefault();
                        const next = { ...colResize.widths };
                        if (event.key === 'Home') delete next[column.key];
                        else next[column.key] = Math.max(minFloor, Math.min(4096,
                          (colResize.effectiveWidth(column.key) ?? def?.width ?? 220) + (event.key === 'ArrowRight' ? 8 : -8)));
                        colResize.setWidths(next);
                      }} title={t('拖动调整列宽 · 双击还原')} {...grip} />
                  )}
                </th>
              );})}
            </tr>
          </thead>
          <tbody>
            {pageRows.map(row => {
              const total = ranks.get(row.accounts[0]?.id)?.size ?? row.accounts.length;
              const isCollapsed = collapsed.has(row.provider);
              return (
                <Fragment key={`group:${row.provider}`}>
                  <tr className="pa-band">
                    <td colSpan={columns.length}><div className="pa-group-band-actions">
                      <button type="button" className="pa-band-toggle" disabled={pending}
                        aria-expanded={!isCollapsed}
                        aria-label={`${isCollapsed ? t('展开') : t('折叠')} ${row.provider}`}
                        onClick={() => handlers.onToggleGroup(row.provider)}>
                        {isCollapsed ? <ChevronRight size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />}
                        <ProviderIcon provider={row.provider} label={row.provider} className="pa-band-logo" />
                        <strong>{row.provider}</strong>
                        <span className="pa-band-count" aria-hidden>{row.accounts.length}{total > row.accounts.length && ` / ${total}`}</span>
                      </button>
                      {groupBalance(row.provider)}
                      {handlers.onGroupBatch && <Button size="xs" variant="outline" disabled={pending}
                        aria-label={`${t('批量操作')} · ${row.provider}`}
                        onClick={() => handlers.onGroupBatch?.(row.provider)}>{t('批量操作')}</Button>}
                    </div></td>
                  </tr>
                  {!isCollapsed && row.pageMembers.map((account, index) => (
                    <AccountTableRow
                      key={JSON.stringify([account.tenant_id, account.provider, account.id, account.generation, account.revision])}
                      account={account} namesHidden={namesHidden} maskOrdinal={maskOrdinals?.get(account.id)}
                      rank={ranks.get(account.id)?.rank ?? index + 1}
                      groupHead={ranks.get(account.id)?.first}
                      groupSize={total}
                      pending={pending}
                      locale={locale}
                      on={handlers}
                      selected={selected.has(account.id)}
                      loginPanel={loginPanelFor(account)}
                      columns={columns}
                      onRead={daily.save} sorted={!!daily.activeUnit} usageRow={daily.receipt(account)}
                      usageQueried={usageQueried}
                      connections={connections?.get(account.id)}
                      connectionsNote={connectionsNote}
                    />
                  ))}
                  {!isCollapsed && row.pageMembers.some(account => unsupported.has(account.id)) && (
                    <tr className="pa-note-row">
                      <td colSpan={columns.length}>
                        <p className="pa-row-notice" role="status">{t('部分账号的登录方式当前页面不支持，其他账号不受影响。')}</p>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      {displayTotal > 25 && <AccountWindowControls win={win} total={displayTotal} />}
      </>}
    </div>
  );
}
