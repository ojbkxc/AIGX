import { Eye, EyeOff } from 'lucide-react';
import Badge from '../../../components/ui/Badge';
import type { Account } from '../types';
import { formatFullTime, toMillis, useCellsT } from './utils';
import AccountStatusBadges from './AccountStatusBadges';
import './cells.css';

export type AccountIdentityCellProps = {
  account: Account;
  namesHidden?: boolean;
  onToggleNamesHidden?: () => void;
};

/** 名字打码（与 A2A maskName 同目标：隐藏时连悬停气泡也不泄露）。 */
export function maskAccountName(value: string, hidden: boolean): string {
  return hidden ? '•••' : value;
}

export function identityPrimaryName(account: Account, t: (key: string, options?: Record<string, string | number>) => string): string {
  const label = account.label?.trim();
  if (label) return label;
  const email = account.email?.trim();
  if (email) return email;
  const nickname = (account as Account & { nickname?: string | null }).nickname?.trim();
  const identity = account.identity?.trim() || nickname;
  if (identity) return identity;
  const shortId = account.id.length > 8 ? `${account.id.slice(0, 8)}…` : account.id;
  return `${shortId} · ${account.provider || t('未知提供商')}`;
}

export default function AccountIdentityCell({ account, namesHidden = false, onToggleNamesHidden }: AccountIdentityCellProps) {
  const t = useCellsT();
  const primary = identityPrimaryName(account, t);
  const email = account.email?.trim() || '';
  const showEmailLine = email !== '' && email !== primary;
  const locale = typeof navigator !== 'undefined' ? navigator.language : 'zh-CN';
  const expiresMs = toMillis(account.credential.expires_at_ms);
  const expiryText = !account.credential.present
    ? t('未保存凭据')
    : expiresMs !== undefined
      ? formatFullTime(expiresMs, locale)
      : t('长期有效');

  const titleLines = [
    `ID: ${account.id}`,
    `Provider: ${account.provider}`,
    `${t('租户')}: ${account.tenant_id}`,
    email && !namesHidden ? `${t('邮箱')}: ${email}` : '',
    `${t('来源锁')}: ${account.source_lock?.id ?? ''} · ${t('版本')} ${account.source_lock?.version ?? ''}`,
    `${t('凭据到期时间')}: ${expiryText}`,
    `${t('更新时间')}: ${formatFullTime(account.updated_at_ms, locale)}`,
  ].filter(Boolean).join('\n');

  return (
    <div className="pa-acct-identity">
      <div className="pa-acct-identity-main" title={titleLines}>
        <strong className="pa-acct-identity-name">{maskAccountName(primary, namesHidden)}</strong>
        {onToggleNamesHidden ? (
          <button
            type="button"
            className="pa-progress pa-cell-muted"
            title={namesHidden ? t('显示账号名') : t('隐藏账号名')}
            aria-label={namesHidden ? t('显示账号名') : t('隐藏账号名')}
            aria-pressed={namesHidden}
            onClick={onToggleNamesHidden}
          >
            {namesHidden ? <EyeOff size={13} aria-hidden /> : <Eye size={13} aria-hidden />}
          </button>
        ) : null}
      </div>
      {showEmailLine ? <span className="pa-cell-muted" title={namesHidden ? t('账号邮箱（已隐藏）') : email}>{maskAccountName(email, namesHidden)}</span> : null}
      <div className="pa-badge-row" title={titleLines}>
        <span className="pa-cell-muted">{[account.channel_id, account.provider].filter(Boolean).join(' · ')} · {t('租户')} {account.tenant_id}</span>
        {account.group ? <Badge tone="neutral">{t('分组')}：{account.group}</Badge> : null}
      </div>
      <AccountStatusBadges account={account} />
    </div>
  );
}

export { AccountStatusBadges };
