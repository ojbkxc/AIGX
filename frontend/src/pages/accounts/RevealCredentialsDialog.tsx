import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import { copyText } from '../../lib/clipboard';
import type { RevealedCredential } from './api';

/**
 * 查看凭据弹窗（照 A2A accounts-credential-reveal）：服务端 `reveal-credentials`
 * 返回的明文只在本次弹窗里显示，默认打码，关闭即清（不写浏览器存储 / 日志）。
 */
export default function RevealCredentialsDialog({ revealed, onClose }: {
  revealed: RevealedCredential | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const [copied, setCopied] = useState('');
  // 换账号或关闭时清掉「已显示」状态与复制提示，避免把明文留在界面上。
  useEffect(() => {
    setShown({});
    setCopied('');
  }, [revealed?.id]);
  if (!revealed) return null;
  const mask = (value: string): string => value.length <= 8
    ? '•'.repeat(value.length)
    : `${value.slice(0, 4)}${'•'.repeat(Math.min(24, value.length - 8))}${value.slice(-4)}`;
  return (
    <Modal
      open
      onClose={onClose}
      title={t('查看凭据')}
      size="md"
      footer={<Button variant="outline" onClick={onClose}>{t('关闭')}</Button>}
    >
      <div className="pa-settings">
        <p className="pa-muted">
          {t('明文只在本次弹窗里显示，关闭后即清空；不会写入浏览器存储或日志。')}
          {' · '}<code>{revealed.provider}</code> · <code>{revealed.id}</code>
        </p>
        {revealed.fields.map(field => (
          <div key={field.key} className="pa-field">
            <span>{field.label} <code>{field.key}</code></span>
            <div className="pa-reveal-row">
              <input className="pa-input" readOnly
                aria-label={field.label}
                value={shown[field.key] ? field.value : mask(field.value)} />
              <Button size="sm" variant="outline"
                onClick={() => setShown(current => ({ ...current, [field.key]: !current[field.key] }))}>
                {shown[field.key] ? t('隐藏') : t('显示')}
              </Button>
              <Button size="sm" variant="outline"
                onClick={() => {
                  void copyText(field.value).then(ok => setCopied(ok ? `${field.key}:ok` : `${field.key}:fail`));
                }}>
                {copied === `${field.key}:ok` ? t('已复制') : t('复制')}
              </Button>
            </div>
            {copied === `${field.key}:fail` && <small className="pa-muted" role="status">{t('无法写入剪贴板，请手动复制。')}</small>}
          </div>
        ))}
      </div>
    </Modal>
  );
}
