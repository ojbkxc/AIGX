import { useTranslation } from 'react-i18next';
import { Fragment, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight } from 'lucide-react';
import Badge from '../../components/ui/Badge';
import Button from '../../components/ui/Button';
import TableColumnSettings from '../../components/ui/TableColumnSettings';
import { tableColcfgKey } from '../../lib/storage-keys';
import { applyTableColumns, readTableColumns, resetTableColumns, writeTableColumns, type TableColumnItem } from '../../lib/tableColumns';
import Switch from '../../components/ui/Switch';
import PluginDetailLink from '../../components/plugins/PluginDetailLink';
import { accountStatusLabel, dispatchReasonLabel } from '../../lib/pluginStatus';
import ProviderIcon from './ProviderIcon';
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
  account, rank, groupSize, pending, locale, on, selected, loginPanel, columns,
}: {
  account: Account;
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
            ? <a className="pa-link" href={`/model-manage?tab=review&account=${encodeURIComponent(account.pre_enroll_account_id)}&fromProvider=${encodeURIComponent(account.id)}`}>{t('查看审核模型')}</a>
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
  return (
    <>
      <tr className="pa-row" data-account-id={account.id} aria-selected={selected || undefined}>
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
            <dl className="pa-row-detail">
              <div><dt>{t('修订号与代次')}</dt><dd>{account.revision} / {account.generation}</dd></div>
              <div><dt>{t('原包摘要 SHA-256')}</dt><dd><code>{account.source_lock.archive_sha256}</code></dd></div>
              <div><dt>{t('创建时间')}</dt><dd>{formatDateTime(account.created_at_ms, locale)}</dd></div>
              <div><dt>{t('最近更新')}</dt><dd>{formatDateTime(account.updated_at_ms, locale)}</dd></div>
            </dl>
          </td>
        </tr>
      )}
    </>
  );
}

export default function AccountTable({
  rows, counts, pending, locale, handlers, loginPanelFor, unsupported, selected, collapsed,
}: {
  rows: ProviderAccountRow<Account>[];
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
  const [columnState, setColumnState] = useState(() => readTableColumns(columnKey, columnDefs));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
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
        <span> · {t('已授权')} {counts.active}</span>
        <span> · {t('待登录')} {counts.pending_login}</span>
        <span> · {t('已停用')} {counts.disabled}</span>
        <span> · {t('已撤销')} {counts.revoked}</span>
      </p>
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
                  {t(columnDefs.find(def => def.key === column.key)?.label ?? column.key)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(row => {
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
                        <span className="pa-band-count" aria-hidden>{row.accounts.length}</span>
                      </button>
                    </td>
                  </tr>
                  {!isCollapsed && row.accounts.map((account, index) => (
                    <AccountTableRow
                      key={account.id}
                      account={account}
                      rank={index + 1}
                      groupSize={row.accounts.length}
                      pending={pending}
                      locale={locale}
                      on={handlers}
                      selected={selected.has(account.id)}
                      loginPanel={loginPanelFor(account)}
                      columns={columns}
                    />
                  ))}
                  {!isCollapsed && row.accounts.some(account => unsupported.has(account.id)) && (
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
    </div>
  );
}
