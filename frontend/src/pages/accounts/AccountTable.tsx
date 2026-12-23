import { useTranslation } from 'react-i18next';
import { Fragment, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, GripVertical } from 'lucide-react';
import Badge from '../../components/ui/Badge';
import Button from '../../components/ui/Button';
import TableColumnSettings from '../../components/ui/TableColumnSettings';
import { tableColcfgKey } from '../../lib/storage-keys';
import { applyTableColumns, readTableColumns, resetTableColumns, writeTableColumns, type TableColumnItem } from '../../lib/tableColumns';
import Switch from '../../components/ui/Switch';
import PluginDetailLink from '../../components/plugins/PluginDetailLink';
import { accountStatusLabel, dispatchReasonLabel } from '../../lib/pluginStatus';
import { AccountWindowControls, accountPageWindow, useAccountWindow } from './AccountListControls';
import ProviderIcon from './ProviderIcon';
import { AccountMobileList, useAccountMobile } from './AccountMobileView';
import {
  credentialView, displayName, expiryState, formatDateTime, sourceLabel,
  type AccountStatusCounts, type ExpiryState, type ProviderAccountRow,
} from './mappers';
import type { Account, AccountStatus } from './types';
import './accounts.css';

const STATUS_TONE: Record<AccountStatus, 'success' | 'warning' | 'neutral' | 'danger'> = {
  active: 'success',
  pending_login: 'warning',
  disabled: 'neutral',
  revoked: 'danger',
};

/** 表格列（照 A2A accounts 表的列语义；AIGX 无后端数据的列——代理/连接数/限流/余额——不渲染）。 */
export const ACCOUNT_TABLE_COLUMNS = [
  { key: 'pick', label: '选择' },
  { key: 'order', label: '顺序' },
  { key: 'account', label: '账号' },
  { key: 'status', label: '状态' },
  { key: 'expiry', label: '有效期' },
  { key: 'catalog', label: '模型目录' },
  { key: 'actions', label: '操作' },
] as const;

const columnKey = tableColcfgKey('plugin-provider-accounts');
const columnDefs = ACCOUNT_TABLE_COLUMNS.map(column => ({
  ...column,
  locked: ['pick', 'account', 'status', 'actions'].includes(column.key),
  align: column.key === 'actions' ? 'right' as const : 'left' as const,
}));
type ColumnKey = typeof ACCOUNT_TABLE_COLUMNS[number]['key'];

export type RowActionHandlers = {
  onLogin: (account: Account) => void;
  onRenew: (account: Account) => void;
  onRevoke: (account: Account) => void;
  onCancelLogin: (account: Account) => void;
  onToggleStatus: (account: Account, nextEnabled: boolean) => void;
  onSettings: (account: Account) => void;
  onTogglePick: (accountId: string, next: boolean) => void;
  onMove: (accountId: string, delta: -1 | 1) => void;
  onDropAt?: (sourceId: string, targetId: string, after: boolean) => void;
  onPickVisible?: (next: boolean) => void;
  onToggleGroup: (provider: string) => void;
  /** 失败重查：重新读取该账号的服务端状态（不改写）。 */
  onRequery: (account: Account) => void;
};

function expiryText(t: ReturnType<typeof useTranslation>['t'], expiry: ExpiryState): string {
  if (expiry.kind === 'none') return t('未设置');
  if (expiry.kind === 'expired') return t('已过期 {{days}} 天', { days: expiry.days });
  if (expiry.kind === 'soon') return t('{{days}} 天内到期', { days: expiry.days });
  return t('{{days}} 天后到期', { days: expiry.days });
}

function AccountTableRow({
  account, rank, groupSize, pending, locale, on, selected, loginPanel, columns, compact = false,
}: {
  account: Account;
  compact?: boolean;
  rank: number;
  groupSize: number;
  pending: boolean;
  locale: string;
  on: RowActionHandlers;
  selected: boolean;
  loginPanel: JSX.Element | null;
  columns: ReturnType<typeof applyTableColumns>;
}) {
  const { t } = useTranslation();
  const now = Date.now();
  const view = credentialView(account.credential, now);
  const expiry = view.kind === 'present'
    ? view.expiry
    : expiryState(account.credential.expires_at_ms, now);
  const [expanded, setExpanded] = useState(false);
  const sessionPending = account.login_session?.phase === 'pending';
  const enabled = account.status === 'active';
  const statusToggleable = account.status === 'active' || account.status === 'disabled';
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
            aria-label={t('选择 {{name}}', { name: displayName(account) })}
            onChange={event => on.onTogglePick(account.id, event.target.checked)}
          />
    </>,
    order: <>
          {on.onDropAt && <button type="button" className="pa-icon-btn pa-drag-grip"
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
            <button type="button" className="pa-icon-btn" disabled={pending || rank <= 1}
              aria-label={t('上移 {{name}}', { name: displayName(account) })}
              onClick={() => on.onMove(account.id, -1)}>
              <ArrowUp size={13} aria-hidden />
            </button>
            <button type="button" className="pa-icon-btn" disabled={pending || rank >= groupSize}
              aria-label={t('下移 {{name}}', { name: displayName(account) })}
              onClick={() => on.onMove(account.id, 1)}>
              <ArrowDown size={13} aria-hidden />
            </button>
          </span>
    </>,
    account: <>
          <div className="pa-acct">
            <strong className="pa-acct-name">{displayName(account)}</strong>
            {account.label ? <span className="pa-acct-sub">{sourceLabel(account.source_lock)}</span> : null}
            <span className="pa-acct-sub">{[account.channel_id, account.provider].filter(Boolean).join(' · ')} · {t('租户')} {account.tenant_id}</span>
            {account.group && <Badge tone="neutral">{t('分组')}：{account.group}</Badge>}
            <code className="pa-row-id">{account.id}</code>
          </div>
    </>,
    status: <>
          <div className="pa-status-cell">
            <Switch
              checked={enabled}
              disabled={pending || !statusToggleable}
              ariaLabel={`${enabled ? t('停用') : t('启用')} ${displayName(account)}`}
              title={enabled
                ? t('已启用，点击停用（取消新派发资格，可再启用）')
                : account.status === 'disabled'
                  ? t('已停用，点击启用')
                  : t('当前状态不支持开关（待登录 / 已撤销请在操作列处理）')}
              onChange={next => on.onToggleStatus(account, next)}
            />
            <Badge tone={STATUS_TONE[account.status]}>{accountStatusLabel(account.status, t)}</Badge>
            <span className={`pa-dispatch pa-dispatch-${account.dispatch.eligible ? 'ok' : 'blocked'}`}>
              {dispatchReasonLabel(account.dispatch.reason, t)}
            </span>
          </div>
    </>,
    expiry: <>
          {view.kind === 'absent'
            ? <span className="pa-muted" title={t('尚未保存服务端凭据')}>—</span>
            : (
              <span title={account.credential.expires_at_ms
                ? `${expiryText(t, expiry)}（${formatDateTime(account.credential.expires_at_ms, locale)}）`
                : expiryText(t, expiry)}>
                {expiryText(t, expiry)}
              </span>
            )}
    </>,
    catalog: <>
          {account.pre_enroll_account_id
            ? <Link className="pa-link" to={`/model-manage?tab=review&account=${encodeURIComponent(account.pre_enroll_account_id)}&fromProvider=${encodeURIComponent(account.id)}`}>{t('查看审核模型')}</Link>
            : <span className="pa-muted">{t('未关联')}</span>}
    </>,
    actions: <>
          <div className="pa-row-actions">
            {!sessionPending && account.status !== 'revoked' && (
              <Button size="xs" variant="outline" disabled={pending} onClick={() => on.onLogin(account)}>{t('登录')}</Button>
            )}
            {sessionPending && (
              <Button size="xs" variant="outline" disabled={pending} onClick={() => on.onCancelLogin(account)}>{t('取消登录')}</Button>
            )}
            {enabled && (
              <Button size="xs" variant="outline" disabled={pending} onClick={() => on.onRenew(account)}>{t('续期')}</Button>
            )}
            <Button size="xs" variant="outline" disabled={pending} onClick={() => on.onSettings(account)}>{t('设置')}</Button>
            <Button size="xs" variant="ghost" disabled={pending} title={t('重新读取该账号的服务端状态，不改写')}
              onClick={() => on.onRequery(account)}>{t('重查')}</Button>
            <PluginDetailLink lock={account.source_lock} />
            <Button size="xs" variant="ghost" onClick={() => setExpanded(value => !value)} aria-expanded={expanded}>
              {expanded ? t('收起详情') : t('详情')}
            </Button>
            {account.status !== 'revoked' && (
              <Button size="xs" variant="danger" disabled={pending} onClick={() => on.onRevoke(account)}>{t('撤销')}</Button>
            )}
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
    data-provider={account.provider} aria-label={displayName(account)}>
    <div className="pa-mobile-card-head">{cells.pick}{cells.order}</div>
    {cells.account}{cells.status}
    <div>{t('有效期')}：{cells.expiry}</div>
    <div>{t('模型目录')}：{cells.catalog}</div>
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
}) {
  const { t } = useTranslation();
  const ranks = useMemo(() => new Map(orderedRows.flatMap(group => group.accounts.map((account, index) =>
    [account.id, { rank: index + 1, size: group.accounts.length }] as const))), [orderedRows]);
  const matched = rows.flatMap(group => group.accounts);
  const pickCount = matched.reduce((count, account) => count + Number(selected.has(account.id)), 0);
  const [columnState, setColumnState] = useState(() => readTableColumns(columnKey, columnDefs));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const mobile = useAccountMobile();
  const displayTotal = rows.reduce((n, group) => n + (collapsed.has(group.provider) ? 0 : group.accounts.length), 0);
  const win = useAccountWindow(windowScope, displayTotal);
  const mobileStep = 25;
  const [mobileCursor, setMobileCursor] = useState({ scope: windowScope, count: mobileStep });
  const mobileLimit = mobileCursor.scope === windowScope ? mobileCursor.count : mobileStep;
  const mobileShown = Math.min(displayTotal, mobileLimit);
  const pageRows = mobile
    ? accountPageWindow(rows, collapsed, 0, mobileShown)
    : accountPageWindow(rows, collapsed, win.offset, win.end);
  const columns = applyTableColumns(columnState, columnDefs);
  const changeColumns = (items: TableColumnItem[], persist: boolean) => {
    const next = { ...columnState, items };
    setColumnState(next);
    if (persist) writeTableColumns(columnKey, next);
  };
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
      {mobile ? <AccountMobileList groups={pageRows} collapsed={collapsed} pending={pending} unsupported={unsupported}
        totalFor={provider => orderedRows.find(group => group.provider === provider)?.accounts.length ?? 0}
        toggle={handlers.onToggleGroup}
        shownCount={mobileShown}
        totalCount={displayTotal}
        onLoadMore={() => setMobileCursor({ scope: windowScope, count: mobileLimit + mobileStep })}
        renderAccount={account => <AccountTableRow key={account.id} compact
          account={account} rank={ranks.get(account.id)?.rank ?? 1} groupSize={ranks.get(account.id)?.size ?? 1}
          pending={pending} locale={locale} on={handlers} selected={selected.has(account.id)}
          loginPanel={loginPanelFor(account)} columns={columns} />} /> : <>
      <div ref={anchorRef} style={{ position: 'relative', display: 'inline-block' }}>
        <Button size="sm" variant="outline" aria-expanded={settingsOpen} onClick={() => setSettingsOpen(open => !open)}>{t('列设置')}</Button>
        <TableColumnSettings open={settingsOpen} onClose={() => setSettingsOpen(false)} defs={columnDefs}
          items={columnState.items} onChange={changeColumns} onReset={() => setColumnState(resetTableColumns(columnKey, columnDefs))}
          anchorRef={anchorRef} />
      </div>
      <div className="pa-scroll">
        <table className="pa-table">
          <colgroup>
            {columns.map(column => <col data-col={column.key} key={column.key} style={{ width: column.width }} />)}
          </colgroup>
          <thead>
            <tr>
              {columns.map(column => (
                <th key={column.key} data-col={column.key} scope="col"
                  style={{ textAlign: column.align }}>
                  {column.key === 'pick' && handlers.onPickVisible ? <input type="checkbox"
                    aria-label={t('全选当前结果')} disabled={pending || !matched.length}
                    checked={matched.length > 0 && pickCount === matched.length}
                    ref={node => { if (node) node.indeterminate = pickCount > 0 && pickCount < matched.length; }}
                    onChange={event => handlers.onPickVisible?.(event.target.checked)} />
                    : t(columnDefs.find(def => def.key === column.key)?.label ?? column.key)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {pageRows.map(row => {
              const total = ranks.get(row.accounts[0]?.id)?.size ?? row.accounts.length;
              const isCollapsed = collapsed.has(row.provider);
              return (
                <Fragment key={`group:${row.provider}`}>
                  <tr className="pa-band">
                    <td colSpan={columns.length}>
                      <button type="button" className="pa-band-toggle" disabled={pending}
                        aria-expanded={!isCollapsed}
                        aria-label={`${isCollapsed ? t('展开') : t('折叠')} ${row.provider}`}
                        onClick={() => handlers.onToggleGroup(row.provider)}>
                        {isCollapsed ? <ChevronRight size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />}
                        <ProviderIcon provider={row.provider} label={row.provider} className="pa-band-logo" />
                        <strong>{row.provider}</strong>
                        <span className="pa-band-count" aria-hidden>{row.accounts.length}{total > row.accounts.length && ` / ${total}`}</span>
                      </button>
                    </td>
                  </tr>
                  {!isCollapsed && row.pageMembers.map((account, index) => (
                    <AccountTableRow
                      key={account.id}
                      account={account}
                      rank={ranks.get(account.id)?.rank ?? index + 1}
                      groupSize={total}
                      pending={pending}
                      locale={locale}
                      on={handlers}
                      selected={selected.has(account.id)}
                      loginPanel={loginPanelFor(account)}
                      columns={columns}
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
