import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import Badge from '../../components/ui/Badge';
import Button from '../../components/ui/Button';
import PluginDetailLink from '../../components/plugins/PluginDetailLink';
import { accountStatusLabel, dispatchReasonLabel } from '../../lib/pluginStatus';
import {
  credentialView, expiryState, formatDateTime, sourceLabel,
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

export type RowActionHandlers = {
  onLogin: (account: Account) => void;
  onRenew: (account: Account) => void;
  onDisable: (account: Account) => void;
  onEnable: (account: Account) => void;
  onRevoke: (account: Account) => void;
  onCancelLogin: (account: Account) => void;
  onLinkCatalog: (account: Account) => void;
};

function expiryText(t: ReturnType<typeof useTranslation>['t'], expiry: ExpiryState): string {
  if (expiry.kind === 'none') return t('未设置');
  if (expiry.kind === 'expired') return t('已过期 {{days}} 天', { days: expiry.days });
  if (expiry.kind === 'soon') return t('{{days}} 天内到期', { days: expiry.days });
  return t('{{days}} 天后到期', { days: expiry.days });
}

function AccountRowCard({ account, pending, locale, on, loginPanel }: {
  account: Account;
  pending: boolean;
  locale: string;
  on: RowActionHandlers;
  loginPanel: JSX.Element | null;
}) {
  const { t } = useTranslation();
  const now = Date.now();
  const view = credentialView(account.credential, now);
  const expiry = view.kind === 'present' ? view.expiry : expiryState(account.credential.expires_at_ms, now);
  const [expanded, setExpanded] = useState(false);
  const sessionPending = account.login_session?.phase === 'pending';
  const active = account.status === 'active';
  return (
    <li className="pa-row" data-account-id={account.id}>
      <div className="pa-row-main">
        <div className="pa-row-identity">
          <strong>{sourceLabel(account.source_lock)}</strong>
          <span>{account.channel_id} · {account.provider} · {t('租户')} {account.tenant_id}</span>
          <code className="pa-row-id">{account.id}</code>
        </div>
        <div className="pa-row-status">
          <Badge tone={STATUS_TONE[account.status]}>{accountStatusLabel(account.status, t)}</Badge>
          <span className={`pa-dispatch pa-dispatch-${account.dispatch.eligible ? 'ok' : 'blocked'}`}>
            {dispatchReasonLabel(account.dispatch.reason, t)}
          </span>
        </div>
      </div>

      <dl className="pa-row-meta">
        <div>
          <dt>{t('凭据')}</dt>
          <dd>{view.kind === 'absent'
            ? t('尚未保存')
            : t('服务端保管 · 版本 {{version}}', { version: view.version })}</dd>
        </div>
        <div>
          <dt>{t('更新时间')}</dt>
          <dd>{view.kind === 'absent' ? '—' : formatDateTime(view.updatedAtMs, locale)}</dd>
        </div>
        <div>
          <dt>{t('到期')}</dt>
          <dd>
            {expiryText(t, expiry)}
            {account.credential.expires_at_ms ? <small> · {formatDateTime(account.credential.expires_at_ms, locale)}</small> : null}
          </dd>
        </div>
        <div>
          <dt>{t('模型目录')}</dt>
          <dd>{account.pre_enroll_account_id
            ? <a href={`/channels?tab=plugin-accounts&account=${encodeURIComponent(account.pre_enroll_account_id)}&fromProvider=${encodeURIComponent(account.id)}`}>{t('查看审核模型')}</a>
            : t('未关联')}</dd>
        </div>
      </dl>

      <div className="pa-row-actions">
        {active && <Button size="sm" variant="outline" disabled={pending} onClick={() => on.onRenew(account)}>{t('续期')}</Button>}
        {active && <Button size="sm" variant="outline" disabled={pending} onClick={() => on.onDisable(account)}>{t('停用')}</Button>}
        {account.status === 'disabled' && <Button size="sm" variant="outline" disabled={pending} onClick={() => on.onEnable(account)}>{t('启用')}</Button>}
        {!sessionPending && account.status !== 'revoked' && (
          <Button size="sm" variant="outline" disabled={pending} onClick={() => on.onLogin(account)}>{t('登录')}</Button>
        )}
        {sessionPending && (
          <Button size="sm" variant="outline" disabled={pending} onClick={() => on.onCancelLogin(account)}>{t('取消登录')}</Button>
        )}
        {!account.pre_enroll_account_id && account.status !== 'revoked' && !sessionPending && (
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => on.onLinkCatalog(account)}>{t('创建模型目录')}</Button>
        )}
        <PluginDetailLink lock={account.source_lock} />
        <Button size="sm" variant="ghost" onClick={() => setExpanded(value => !value)} aria-expanded={expanded}>
          {expanded ? t('收起详情') : t('详情')}
        </Button>
        {account.status !== 'revoked' && (
          <Button size="sm" variant="danger" disabled={pending} onClick={() => on.onRevoke(account)}>{t('撤销')}</Button>
        )}
      </div>

      {loginPanel}

      {expanded && (
        <dl className="pa-row-detail">
          <div><dt>{t('修订号与代次')}</dt><dd>{account.revision} / {account.generation}</dd></div>
          <div><dt>{t('原包摘要 SHA-256')}</dt><dd><code>{account.source_lock.archive_sha256}</code></dd></div>
          <div><dt>{t('创建时间')}</dt><dd>{formatDateTime(account.created_at_ms, locale)}</dd></div>
          <div><dt>{t('最近更新')}</dt><dd>{formatDateTime(account.updated_at_ms, locale)}</dd></div>
        </dl>
      )}
    </li>
  );
}

export default function AccountTable({
  rows, counts, pending, locale, handlers, loginPanelFor, unsupported,
}: {
  rows: ProviderAccountRow<Account>[];
  counts: AccountStatusCounts;
  pending: boolean;
  locale: string;
  handlers: RowActionHandlers;
  loginPanelFor: (account: Account) => JSX.Element | null;
  unsupported: Set<string>;
}) {
  const { t } = useTranslation();
  return (
    <section className="pa-table" aria-label={t('插件账号列表')}>
      <p className="pa-counts" role="status">
        {t('共 {{total}} 个账号', { total: counts.all })}
        <span> · {t('已授权')} {counts.active}</span>
        <span> · {t('待登录')} {counts.pending_login}</span>
        <span> · {t('已停用')} {counts.disabled}</span>
        <span> · {t('已撤销')} {counts.revoked}</span>
      </p>
      {rows.map(row => (
        <div key={row.provider} className="pa-group">
          <h3 className="pa-group-title">
            {row.provider}
            <span aria-hidden>{row.accounts.length}</span>
          </h3>
          <ul className="pa-group-list">
            {row.accounts.map(account => (
              <AccountRowCard
                key={account.id}
                account={account}
                pending={pending}
                locale={locale}
                on={handlers}
                loginPanel={loginPanelFor(account)}
              />
            ))}
          </ul>
          {row.accounts.some(account => unsupported.has(account.id)) && (
            <p className="pa-row-notice" role="status">{t('部分账号的登录方式当前页面不支持，其他账号不受影响。')}</p>
          )}
        </div>
      ))}
    </section>
  );
}
