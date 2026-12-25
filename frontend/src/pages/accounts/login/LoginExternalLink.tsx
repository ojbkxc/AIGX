import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../../components/ui/Button';

export default function LoginExternalLink({
  authUrl,
  nextUrl,
  userCode,
  noAutoOpen,
  onNoAutoOpenChange,
}: {
  authUrl?: string;
  nextUrl?: string;
  userCode?: string;
  noAutoOpen?: boolean;
  onNoAutoOpenChange?: (next: boolean) => void;
}) {
  const { t } = useTranslation();
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [popupBlocked, setPopupBlocked] = useState(false);

  const openUrl = (target: string) => {
    const win = window.open(target, '_blank', 'noopener,noreferrer');
    if (!win) setPopupBlocked(true);
    else setPopupBlocked(false);
  };

  const copy = async (text: string, kind: 'url' | 'code') => {
    try {
      await navigator.clipboard.writeText(text);
      if (kind === 'url') {
        setCopiedUrl(true);
        window.setTimeout(() => setCopiedUrl(false), 1800);
      } else {
        setCopiedCode(true);
        window.setTimeout(() => setCopiedCode(false), 1800);
      }
    } catch {
      /* ignore clipboard denial */
    }
  };

  if (!authUrl && !nextUrl && !userCode && onNoAutoOpenChange === undefined) return null;

  return (
    <div className="pa-external-link">
      {userCode && (
        <div className="pa-user-code-box">
          <span className="pa-user-code-label">{t('设备授权码')}</span>
          <code className="pa-user-code-value">{userCode}</code>
          <Button size="sm" variant="outline" onClick={() => void copy(userCode, 'code')}>
            {copiedCode ? t('已复制') : t('复制授权码')}
          </Button>
        </div>
      )}
      {authUrl && (
        <div className="pa-external-link-row">
          <input className="pa-input" readOnly value={authUrl} aria-label={t('授权链接')} />
          <Button size="sm" onClick={() => openUrl(authUrl)}>{t('打开授权页')}</Button>
          <Button size="sm" variant="outline" onClick={() => void copy(authUrl, 'url')}>
            {copiedUrl ? t('已复制') : t('复制链接')}
          </Button>
        </div>
      )}
      {nextUrl && (
        <div className="pa-external-link-row">
          <Button size="sm" onClick={() => openUrl(nextUrl)}>{t('打开下一步授权页')}</Button>
        </div>
      )}
      {popupBlocked && (
        <p role="alert" className="pa-login-hint">{t('浏览器拦截了新窗口，请复制上方授权链接手动打开。')}</p>
      )}
      {onNoAutoOpenChange !== undefined && (
        <label className="pa-checkbox-row">
          <input
            type="checkbox"
            checked={!!noAutoOpen}
            onChange={event => onNoAutoOpenChange(event.currentTarget.checked)}
          />
          <span>{t('不自动打开浏览器（仅获取授权链接）')}</span>
        </label>
      )}
    </div>
  );
}
