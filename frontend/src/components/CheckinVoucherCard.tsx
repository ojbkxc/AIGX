import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, ChevronUp, Copy, ExternalLink, Gift, X } from 'lucide-react';
import {
  claimCheckinVoucher,
  getActiveCheckinVoucher,
  type ClaimedVoucherRecord,
  type VoucherCampaign,
  type VoucherHistoryItem,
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

/** 组件内本地兜底过滤（兼容后端未返回 history 的旧响应或单测局部 mock）。 */
function sanitizeHistory(raw: unknown): VoucherHistoryItem[] {
  if (!Array.isArray(raw)) return [];
  const items: VoucherHistoryItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const code = typeof obj.code === 'string' ? obj.code.trim() : '';
    if (!code) continue;
    const inviteUrl = typeof obj.inviteUrl === 'string' && safeVoucherHttps(obj.inviteUrl.trim())
      ? obj.inviteUrl.trim()
      : '';
    items.push({
      campaignId: typeof obj.campaignId === 'string' ? obj.campaignId : '',
      code,
      inviteUrl,
      claimedAt: typeof obj.claimedAt === 'number' && Number.isFinite(obj.claimedAt) ? obj.claimedAt : 0,
    });
  }
  return items;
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
  const [history, setHistory] = useState<VoucherHistoryItem[]>([]);
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [claiming, setClaiming] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [failedImgs, setFailedImgs] = useState<Record<string, boolean>>({});

  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await getActiveCheckinVoucher();
      setHistory(sanitizeHistory(res?.history));
      const item = res?.campaign;
      if (
        !res?.active
        || !item
        || typeof item.id !== 'string'
        || typeof item.inviteUrl !== 'string'
        || !safeVoucherHttps(item.inviteUrl)
      ) {
        setCampaign(null);
        setDismissed(false);
        return;
      }
      if (isDismissed(item.id)) {
        setDismissed(true);
        setCampaign(item);
        return;
      }
      setDismissed(false);
      setCampaign(item);
      setClaimed(res.claimed && typeof res.claimed.code === 'string' && res.claimed.code ? res.claimed : null);
    } catch {
      // 离线或后端接口失败：不展示伪造活动；已加载过的本地已领记录保留在内存里供回看
      setCampaign(null);
    }
  }, []);

  useEffect(() => {
    void load();
    const onSession = (): void => { void load(); };
    window.addEventListener('wb:management-session-changed', onSession);
    return () => window.removeEventListener('wb:management-session-changed', onSession);
  }, [load]);

  const handleCopyCode = async (code: string): Promise<void> => {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(code);
      addToast(t('已复制兑换码'), 'success');
      window.setTimeout(() => setCopiedCode((prev) => (prev === code ? null : prev)), 1800);
    } catch {
      addToast(t('复制失败，请手动选中复制'), 'warning');
    }
  };

  // 活动已下线/拉不到活动、或活动卡已被收起时：保留已领取兑换码回看入口，避免资产找不回。
  if ((!campaign || dismissed) && history.length > 0) {
    const showList = !campaign || historyExpanded;
    return (
      <aside className="ck-voucher-card" aria-label={t('已领取兑换码')}>
        <div className="ck-voucher-head">
          <div className="ck-voucher-brand">
            <span className="ck-voucher-logo-fallback" aria-hidden="true">
              <Gift size={14} />
            </span>
            <span className="ck-voucher-name">{t('已领取兑换码')}</span>
            <span className="ck-voucher-tag">{history.length}</span>
          </div>
          {campaign ? (
            <button
              type="button"
              className="ck-voucher-close"
              aria-label={showList ? t('收起') : t('展开')}
              aria-expanded={showList}
              onClick={() => setHistoryExpanded((prev) => !prev)}
            >
              {showList ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>
          ) : null}
        </div>
        {showList ? (
          <ul className="ck-voucher-history-list">
            {history.map((item) => (
              <li key={`${item.campaignId}:${item.code}`} className="ck-voucher-history-item">
                <div className="ck-voucher-history-row">
                  <code
                    className="ck-voucher-history-code"
                    onClick={() => void handleCopyCode(item.code)}
                    title={t('点击复制')}
                  >
                    {item.code}
                  </code>
                  <button
                    type="button"
                    className="ck-voucher-copy"
                    onClick={() => void handleCopyCode(item.code)}
                    aria-label={`${t('复制')} ${item.code}`}
                  >
                    {copiedCode === item.code ? <Check size={12} /> : <Copy size={12} />}
                    <span>{copiedCode === item.code ? t('已复制') : t('复制')}</span>
                  </button>
                </div>
                <div className="ck-voucher-history-meta">
                  <span>
                    {item.claimedAt > 0 ? new Date(item.claimedAt).toLocaleDateString() : ''}
                  </span>
                  {item.inviteUrl && safeVoucherHttps(item.inviteUrl) ? (
                    <a
                      className="ck-voucher-history-link"
                      href={item.inviteUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <span>{t('去兑换')}</span>
                      <ExternalLink size={11} />
                    </a>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        ) : null}
      </aside>
    );
  }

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
        const claimedCode = res.code;
        const claimedInvite = res.inviteUrl && safeVoucherHttps(res.inviteUrl)
          ? res.inviteUrl
          : campaign.inviteUrl;
        const claimedAt = Date.now();
        setClaimed({ code: claimedCode, inviteUrl: claimedInvite, claimedAt });
        setHistory((prev) => [
          { campaignId: campaign.id, code: claimedCode, inviteUrl: claimedInvite, claimedAt },
          ...prev.filter((h) => h.campaignId !== campaign.id),
        ]);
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
