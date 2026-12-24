import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../../components/ui/Button';
import Modal from '../../../components/ui/Modal';
import { apiExport } from './apiAccess';
import { copyText } from '../../../lib/clipboard';
import { displayName } from '../mappers';
import type { Account } from '../types';
import type { RevealedCredential } from '../api';
import { downloadJson } from './download';
import { ensureSettingsI18n, translateWithVars } from './settingsI18n';

type Phase =
  | { kind: 'probing' }
  | { kind: 'confirm'; probe: { requiresPassword: boolean; requiresConfirm: boolean } }
  | { kind: 'revealing' }
  | { kind: 'revealed'; data: RevealedCredential }
  | { kind: 'error'; message: string };

export default function RevealCredentialsModal({
  open,
  account,
  onClose,
}: {
  open: boolean;
  account: Account;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  ensureSettingsI18n();
  const [phase, setPhase] = useState<Phase>({ kind: 'probing' });
  const [password, setPassword] = useState('');
  const [formError, setFormError] = useState('');
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const [copied, setCopied] = useState('');
  const [downloadError, setDownloadError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open) return;
    setPassword('');
    setFormError('');
    setShown({});
    setCopied('');
    setDownloadError('');
    setPhase({ kind: 'probing' });
    const probeFn = apiExport('probeRevealCredentials');
    if (!probeFn) {
      setPhase({ kind: 'error', message: t('无法探测凭据查看权限，请稍后重试。') });
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    void probeFn(controller.signal, account.id).then(
      probe => {
        if (!controller.signal.aborted) setPhase({ kind: 'confirm', probe });
      },
      error => {
        if (!controller.signal.aborted) {
          setPhase({
            kind: 'error',
            message: translateWithVars(t, '获取凭据失败：{{message}}', { message: error instanceof Error ? error.message : String(error) }),
          });
        }
      },
    );
    return () => { controller.abort(); if (abortRef.current === controller) abortRef.current = null; };
    // 仅在弹窗打开或切换账号时探测一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, account.id, attempt]);

  const close = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setPassword('');
    setPhase({ kind: 'probing' });
    onClose();
  }, [onClose]);

  const confirmReveal = async () => {
    if (phase.kind !== 'confirm') return;
    const probe = phase.probe;
    if (probe.requiresPassword && !password.trim()) {
      setFormError(t('请先输入管理员密码。'));
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setPhase({ kind: 'revealing' });
    setFormError('');
    try {
      const revealFn = apiExport('revealCredentials');
      if (!revealFn) throw new Error('revealCredentials unavailable');
      const data = await revealFn(controller.signal, account.id);
      if (!controller.signal.aborted) setPhase({ kind: 'revealed', data });
    } catch (error) {
      if (!controller.signal.aborted) {
        setPhase({
          kind: 'error',
          message: translateWithVars(t, '获取凭据失败：{{message}}', { message: error instanceof Error ? error.message : String(error) }),
        });
      }
    }
  };

  if (!open) return null;

  const mask = (value: string): string => value.length <= 8
    ? '•'.repeat(value.length)
    : `${value.slice(0, 4)}${'•'.repeat(Math.min(24, value.length - 8))}${value.slice(-4)}`;

  const busy = phase.kind === 'probing' || phase.kind === 'revealing';

  return (
    <Modal
      open
      onClose={close}
      title={t('查看凭据')}
      size="md"
      disabledClose={busy}
      footer={
        <>
          <Button type="button" variant="ghost" onClick={close} disabled={busy}>{t('关闭')}</Button>
          {phase.kind === 'confirm' && (
            <Button type="button" onClick={() => void confirmReveal()}>{t('确认查看')}</Button>
          )}
          {phase.kind === 'error' && (
            <Button type="button" variant="outline" onClick={() => setAttempt(n => n + 1)}>{t('重试')}</Button>
          )}
        </>
      }
    >
      <div className="pa-settings">
        {phase.kind === 'probing' && <p role="status">{t('凭据获取中…')}</p>}
        {phase.kind === 'confirm' && (
          <>
            <p>{t('将向服务端请求该账号的凭据明文，明文只在本次弹窗里显示，不写入浏览器存储。')}</p>
            <strong>{displayName(account)}</strong> · <code>{account.id}</code>
            {phase.probe.requiresPassword && (
              <label className="pa-field">
                <span>{t('管理员密码')}</span>
                <input
                  className="pa-input"
                  type="password"
                  autoComplete="current-password"
                  aria-label={t('管理员密码')}
                  placeholder={t('输入管理员密码后确认')}
                  value={password}
                  onChange={event => { setPassword(event.target.value); setFormError(''); }}
                />
              </label>
            )}
            {formError && <p role="alert">{formError}</p>}
          </>
        )}
        {phase.kind === 'revealing' && <p role="status">{t('凭据获取中…')}</p>}
        {phase.kind === 'error' && <p role="alert">{phase.message}</p>}
        {phase.kind === 'revealed' && (
          <>
            <p className="pa-muted">{t('明文只在本次弹窗里显示，关闭后即清空；不会写入浏览器存储或日志。')}</p>
            {phase.data.fields.map(field => (
              <div key={field.key} className="pa-field">
                <span>{field.label} <code>{field.key}</code></span>
                <div className="pa-login-actions" style={{ flexWrap: 'nowrap' }}>
                  <input
                    className="pa-input"
                    readOnly
                    aria-label={field.label}
                    value={shown[field.key] ? field.value : mask(field.value)}
                  />
                  <Button type="button" size="sm" variant="outline" onClick={() => setShown(current => ({ ...current, [field.key]: !current[field.key] }))}>
                    {shown[field.key] ? t('隐藏') : t('显示')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => { void copyText(field.value).then(ok => setCopied(ok ? `${field.key}:ok` : `${field.key}:fail`)); }}
                  >
                    {copied === `${field.key}:ok` ? t('已复制') : t('复制')}
                  </Button>
                </div>
              </div>
            ))}
            {copied.endsWith(':fail') && <small className="pa-muted" role="status">{t('无法写入剪贴板，请手动复制。')}</small>}
            <div className="pa-login-actions">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  try {
                    setDownloadError('');
                    downloadJson(`aigx-credentials-${phase.data.id}.json`, phase.data);
                  } catch (error) {
                    setDownloadError(error instanceof Error ? error.message : String(error));
                  }
                }}
              >
                {t('下载凭据 JSON')}
              </Button>
            </div>
            {downloadError && <p role="alert">{downloadError}</p>}
          </>
        )}
      </div>
    </Modal>
  );
}
