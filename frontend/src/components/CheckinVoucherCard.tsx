import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy, ExternalLink, Gift, X } from 'lucide-react';
import {
  claimCheckinVoucher,
  getActiveCheckinVoucher,
  type ClaimedVoucherRecord,
  type VoucherCampaign,
} from '../api/checkinVoucher';
import { Button } from './ui';
import { useToast } from './Toast';
import './CheckinVoucherCard.css';

const DISMISS_STORAGE_PREFIX = 'aigx:voucher:dismissed:';

function dismissKey(campaignId: string): string {
  return `${DISMISS_STORAGE_PREFIX}${campaignId}`;
}

function isDismissed(campaignId: string): boolean {
  try {
    return localStorage.getItem(dismissKey(campaignId)) === '1';
  } catch {
    return false;
  }
}

function markDismissed(campaignId: string): void {
  try {
    localStorage.setItem(dismissKey(campaignId), '1');
  } catch {
    // 隐私模式或存储受限时仅本次会话收起
  }
}

/** 兑换跳转只允许 https 且不含内嵌账号密码（与后端同判据）。 */
export function safeVoucherHttps(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && Boolean(url.host);
  } catch {
    return false;
  }
}

/** 图片仅放行官网图床固定路径（不带 query/hash），其余一律用内置图标兜底，防追踪/注入。 */
export function safeVoucherImage(value: string): string {
  const trimmed = (value || '').trim();
  if (!trimmed) return '';
  try {
    const url = new URL(trimmed);
    if (url.search || url.hash) return '';
    if (
      url.origin === 'https://agent2api.dev'
      && /^\/(?:ad-assets\/[\w-]+\.(?:png|jpg|jpeg|webp)|api\/media\/[a-f0-9-]+\.(?:png|jpg|webp))$/.test(url.pathname)
    ) {
      return trimmed;
    }
    if (url.origin === 'https://cdn.agent2api.dev' && /^\/advertisements\/[\w-]+\.(?:png|jpg|jpeg|webp)$/.test(url.pathname)) {
      return trimmed;
    }
  } catch {
    return '';
  }
  return '';
}

/**
 * 签到中心右下角福利兑换码浮卡（对照 A2A v3.7.5 `checkin-voucher-card.tsx`）。
 * - 只有后端联网拉到官网有效活动（active=true 且兑换链接合法）才展示；离线/失败保持隐藏；
 * - 领取走真实后端 `/claim`（远端扣库存 + 本地 KV 持久化），售罄自动隐藏，失败如实弹错误；
 * - 关闭/不再提醒按活动 ID 记在本地 localStorage，已领兑换码仍可从 active 接口回看。
 */
export default function CheckinVoucherCard(): JSX.Element | null {
  const { t } = useTranslation();
  const addToast = useToast();
  const [campaign, setCampaign] = useState<VoucherCampaign | null>(null);
  const [claimed, setClaimed] = useState<ClaimedVoucherRecord | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [claiming, setClaiming] = useState(false);
  const [copied, setCopied] = useState(false);
  const [failedImgs, setFailedImgs] = useState<Record<string, boolean>>({});

  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await getActiveCheckinVoucher();
      const item = res?.campaign;
      if (
        !res?.active
        || !item
        || typeof item.id !== 'string'
        || typeof item.inviteUrl !== 'string'
        || !safeVoucherHttps(item.inviteUrl)
      ) {
        setCampaign(null);
        return;
      }
      if (isDismissed(item.id)) {
        setDismissed(true);
        return;
      }
      setDismissed(false);
      setCampaign(item);
      setClaimed(res.claimed && typeof res.claimed.code === 'string' && res.claimed.code ? res.claimed : null);
    } catch {
      // 离线或后端接口失败：保持隐藏，不展示任何占位/伪造活动
      setCampaign(null);
    }
  }, []);

  useEffect(() => {
    void load();
    const onSession = (): void => { void load(); };
    window.addEventListener('wb:management-session-changed', onSession);
    return () => window.removeEventListener('wb:management-session-changed', onSession);
  }, [load]);

  if (!campaign || dismissed) return null;

  const handleClose = (): void => {
    markDismissed(campaign.id);
    setDismissed(true);
  };

  const handleClaim = async (): Promise<void> => {
    if (claiming) return;
    setClaiming(true);
    try {
      const res = await claimCheckinVoucher(campaign.id);
      if (res?.claimed && typeof res.code === 'string' && res.code) {
        setClaimed({
          code: res.code,
          inviteUrl: res.inviteUrl && safeVoucherHttps(res.inviteUrl) ? res.inviteUrl : campaign.inviteUrl,
          claimedAt: Date.now(),
        });
        addToast(t('兑换码已领取'), 'success');
      } else if (res?.soldOut) {
        addToast(res.message || t('当前兑换码已领完'), 'warning');
        setCampaign(null);
      } else {
        addToast(res?.message || t('领取失败，请稍后再试'), 'error');
      }
    } catch (err) {
      addToast(err instanceof Error && err.message ? err.message : t('领取失败，请检查网络后重试'), 'error');
    } finally {
      setClaiming(false);
    }
  };

  const handleCopy = async (): Promise<void> => {
    if (!claimed?.code) return;
    try {
      await navigator.clipboard.writeText(claimed.code);
      setCopied(true);
      addToast(t('已复制兑换码'), 'success');
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      addToast(t('复制失败，请手动选中复制'), 'warning');
    }
  };

  const handleRedeem = (): void => {
    const target = claimed?.inviteUrl && safeVoucherHttps(claimed.inviteUrl)
      ? claimed.inviteUrl
      : campaign.inviteUrl;
    if (safeVoucherHttps(target)) window.open(target, '_blank', 'noopener,noreferrer');
  };

  const lightUrl = safeVoucherImage(campaign.imageUrl);
  const darkUrl = safeVoucherImage(campaign.imageDarkUrl) || lightUrl;
  const showLogo = (lightUrl && !failedImgs[lightUrl]) || (darkUrl && !failedImgs[darkUrl]);

  return (
    <aside className="ck-voucher-card" aria-label={campaign.sponsorName || t('合作福利')}>
      <div className="ck-voucher-head">
        <div className="ck-voucher-brand">
          {showLogo ? (
            <picture className="ck-voucher-logo">
              {lightUrl ? (
                <img
                  className="ck-voucher-logo-img ck-voucher-logo-light"
                  src={lightUrl}
                  alt=""
                  referrerPolicy="no-referrer"
                  onError={() => setFailedImgs((prev) => ({ ...prev, [lightUrl]: true }))}
                />
              ) : null}
              {darkUrl ? (
                <img
                  className="ck-voucher-logo-img ck-voucher-logo-dark"
                  src={darkUrl}
                  alt=""
                  referrerPolicy="no-referrer"
                  onError={() => setFailedImgs((prev) => ({ ...prev, [darkUrl]: true }))}
                />
              ) : null}
            </picture>
          ) : (
            <span className="ck-voucher-logo-fallback" aria-hidden="true">
              <Gift size={14} />
            </span>
          )}
          <span className="ck-voucher-name">{campaign.sponsorName}</span>
          <span className="ck-voucher-tag">{t('合作福利')}</span>
        </div>
        <button type="button" className="ck-voucher-close" aria-label={t('关闭')} onClick={handleClose}>
          <X size={14} />
        </button>
      </div>

      <div className="ck-voucher-title">{campaign.headline}</div>

      {claimed?.code ? (
        <>
          <div className="ck-voucher-code-box">
            <div className="ck-voucher-code-head">
              <span>{t('你的专属兑换码')}</span>
              <button type="button" className="ck-voucher-copy" onClick={() => void handleCopy()}>
                {copied ? <Check size={12} /> : <Copy size={12} />}
                <span>{copied ? t('已复制') : t('复制')}</span>
              </button>
            </div>
            <div className="ck-voucher-code" onClick={() => void handleCopy()} title={t('点击复制')}>
              <code>{claimed.code}</code>
            </div>
          </div>
          <div className="ck-voucher-actions">
            <Button variant="primary" size="sm" className="flex-1" onClick={handleRedeem}>
              <span>{t('去兑换')}</span>
              <ExternalLink size={12} />
            </Button>
            <Button variant="ghost" size="sm" onClick={handleClose}>
              {t('收起')}
            </Button>
          </div>
        </>
      ) : (
        <>
          {campaign.description ? <p className="ck-voucher-desc">{campaign.description}</p> : null}
          <div className="ck-voucher-actions">
            <Button
              variant="primary"
              size="sm"
              className="flex-1"
              disabled={claiming}
              onClick={() => void handleClaim()}
            >
              <Gift size={12} />
              <span>{claiming ? t('领取中…') : t('立即领取兑换码')}</span>
            </Button>
            <Button variant="ghost" size="sm" onClick={handleClose}>
              {t('不再提醒')}
            </Button>
          </div>
        </>
      )}
    </aside>
  );
}
