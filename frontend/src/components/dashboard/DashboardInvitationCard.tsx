import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ArrowUpRight, Copy, UserPlus } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { getToken } from '../../api/auth-session';
import { copyText } from '../../lib/clipboard';
import { formatNumber } from '../../lib/format';
import Button from '../ui/Button';
import './DashboardInvitationCard.css';

type LinkAction = {
  userId: string | number;
  code?: string;
  status: 'creating' | 'create-error' | 'copying' | 'copied' | 'copy-error' | 'created';
};

export default function DashboardInvitationCard() {
  const { t, i18n } = useTranslation();
  const heading = useId();
  const urlLabel = useId();
  const [lastAction, setAction] = useState<LinkAction | null>(null);

  // Scope personal invitation data to this mounted dashboard. /api/aff can
  // create a code, so only call it for an explicit first-link action.
  const profile = useQuery({
    queryKey: ['dashboard', 'referral-profile', heading],
    queryFn: async () => {
      const session = getToken();
      const result = await api.getMe();
      if (session !== getToken() || result.success !== true || result.data?.id == null) throw new Error();
      const { id, aff_code, aff_count } = result.data;
      return { id, aff_code, aff_count };
    },
    gcTime: 0,
    retry: false,
  });
  const user = profile.isError ? null : profile.data;
  const action = lastAction && user && lastAction.userId === user.id ? lastAction : null;
  const profileCode = user && typeof user.aff_code === 'string' ? user.aff_code.trim() : null;
  const code = profileCode || action?.code;
  const link = code ? `${window.location.origin}/register?aff=${encodeURIComponent(code)}` : '';
  const profileReady = user?.id != null && profileCode != null;
  const cashback = useQuery({
    queryKey: ['dashboard', 'referral-cashback', 'personal'],
    queryFn: async ({ signal }) => {
      const result = await api.referralCashback(signal);
      const rate = result?.data?.rate_percent;
      if (!result?.success || typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 100) {
        throw new Error('Invalid cashback rate');
      }
      return rate;
    },
    staleTime: 60_000,
    retry: false,
  });
  const hasRate = !cashback.isError && typeof cashback.data === 'number' && cashback.data > 0;
  const count = user?.aff_count;
  const creating = action?.status === 'creating';
  const copying = action?.status === 'copying';

  const createLink = async () => {
    if (!user || !profileReady || creating) return;
    const session = getToken();
    setAction({ userId: user.id, status: 'creating' });
    try {
      const result = await api.getAffCode();
      if (session !== getToken()) return;
      if (!result?.success || typeof result.data !== 'string' || !result.data.trim()) {
        throw new Error('Invalid referral code');
      }
      setAction({ userId: user.id, code: result.data.trim(), status: 'created' });
    } catch {
      if (session === getToken()) setAction({ userId: user.id, status: 'create-error' });
    }
  };

  const copyLink = async () => {
    if (!user || !code || !link || copying) return;
    setAction({ userId: user.id, code, status: 'copying' });
    const copied = await copyText(link).catch(() => false);
    setAction({ userId: user.id, code, status: copied ? 'copied' : 'copy-error' });
  };

  return (
    <section className="dashboard-invitation" aria-labelledby={heading}>
      <div className="dashboard-invitation-intro">
        <div className="dashboard-invitation-icon"><UserPlus size={22} aria-hidden="true" /></div>
        <div>
          <h2 id={heading}>{t('邀请好友')}</h2>
          <p>{t('分享你的邀请链接，好友可通过链接注册。')}</p>
          <div className="dashboard-invitation-evidence">
            {hasRate && (
              <span className="dashboard-invitation-rate">
                {t('符合条件的充值返现 {{rate}}', {
                  rate: formatNumber((cashback.data ?? 0) / 100, i18n.language, { style: 'percent', maximumFractionDigits: 2 }),
                })}
              </span>
            )}
            {typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 && (
              <span>{t('已邀请 {{countLabel}} 人', { countLabel: formatNumber(count, i18n.language) })}</span>
            )}
          </div>
          {cashback.isError && (
            <p role="status">{t('返现比例暂不可用')}{' '}
              <Button size="sm" variant="ghost" loading={cashback.isFetching} onClick={() => void cashback.refetch()}>
                {t('重试返现比例')}
              </Button>
            </p>
          )}
        </div>
      </div>
      <div className="dashboard-invitation-share">
        {link ? (
          <>
            <label htmlFor={urlLabel}>{t('你的邀请链接')}</label>
            <div className="dashboard-invitation-input">
              <input id={urlLabel} type="text" value={link} readOnly onFocus={(event) => event.currentTarget.select()} />
              <Button loading={copying} onClick={() => void copyLink()}>
                <Copy size={16} aria-hidden="true" />{t('复制邀请链接')}
              </Button>
            </div>
          </>
        ) : profile.isPending ? (
          <p role="status">{t('正在读取邀请信息…')}</p>
        ) : profileReady ? (
          <Button loading={creating} onClick={() => void createLink()}>{t('获取邀请链接')}</Button>
        ) : (
          <div className="dashboard-invitation-input">
            <p role="status">{t('邀请链接暂不可用')}</p>
            <Button variant="outline" loading={profile.isFetching} onClick={() => void profile.refetch()}>
              {t('重试邀请信息')}
            </Button>
          </div>
        )}
        {action?.status === 'create-error' && <p role="alert">{t('未能生成邀请链接，请重试。')}</p>}
        {action?.status === 'created' && <p role="status">{t('邀请链接已就绪，可复制分享。')}</p>}
        {action?.status === 'copied' && <p role="status">{t('邀请链接已复制')}</p>}
        {action?.status === 'copy-error' && <p role="alert">{t('复制失败，请手动选中复制')}</p>}
        <Link className="dashboard-invitation-wallet" to="/wallet">
          {t('在钱包查看推荐明细')}<ArrowUpRight size={16} aria-hidden="true" />
        </Link>
      </div>
    </section>
  );
}
