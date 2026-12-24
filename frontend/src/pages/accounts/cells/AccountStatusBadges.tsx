import Badge, { type BadgeTone } from '../../../components/ui/Badge';
import type { Account, AccountStatus } from '../types';
import { toMillis, useCellsT } from './utils';

export type AccountStatusBadgesProps = {
  account: Account;
};

const STATUS_TONE: Record<AccountStatus, BadgeTone> = {
  active: 'success',
  disabled: 'neutral',
  revoked: 'danger',
  pending_login: 'warning',
};

export default function AccountStatusBadges({ account }: AccountStatusBadgesProps) {
  const t = useCellsT();
  const now = Date.now();
  const expiresMs = toMillis(account.credential.expires_at_ms);
  const expired = account.credential.present && expiresMs !== undefined && expiresMs <= now;
  const needsRelogin = expired || (account as Account & { needsRelogin?: boolean }).needsRelogin === true;
  const proxyError = (account.proxy as { error?: unknown } | null | undefined)?.error;
  const limiterCount = account.limiters?.length ?? 0;
  const isIntl = account.provider.endsWith('-intl') || (account as Account & { edition?: string }).edition === 'intl';

  const statusText: Record<AccountStatus, string> = {
    active: t('已授权'),
    disabled: t('已停用'),
    revoked: t('已撤销'),
    pending_login: t('待登录'),
  };

  return (
    <div className="pa-badge-row">
      <Badge tone={STATUS_TONE[account.status]}>{statusText[account.status]}</Badge>
      {needsRelogin ? <Badge tone="danger">{t('需要重新登录')}</Badge> : null}
      {expired ? <Badge tone="danger">{t('凭据已过期')}</Badge> : null}
      {account.status !== 'revoked' ? (
        !account.credential.present || account.status === 'pending_login'
          ? <Badge tone="warning">{t('未登录')}</Badge>
          : !expired
            ? <Badge tone="success">{t('凭据存在')}</Badge>
            : null
      ) : null}
      {limiterCount > 0 ? (
        <span title={t('共 {{n}} 条限制器规则', { n: limiterCount })}>
          <Badge tone="info">{t('有限流规则')}</Badge>
        </span>
      ) : null}
      {typeof proxyError === 'string' && proxyError ? (
        <span title={t('代理不可用：{{error}}', { error: proxyError })}>
          <Badge tone="danger">{t('代理异常')}</Badge>
        </span>
      ) : null}
      {isIntl ? <Badge tone="info">{t('国际版')}</Badge> : null}
    </div>
  );
}
