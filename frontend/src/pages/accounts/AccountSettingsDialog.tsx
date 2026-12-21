import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import { credentialView, displayName, formatDateTime, sourceLabel } from './mappers';
import type { Account } from './types';
import './accounts.css';

/**
 * 账号「设置」弹窗（对应 A2A accounts-settings-dialog）：改备注名、启停、
 * 撤销、创建模型目录与完整身份信息。只暴露 AIGX 后端真实支持的动作。
 */
export default function AccountSettingsDialog({ account, pending, onClose, onSaveLabel, onRevoke, onLinkCatalog }: {
  account: Account | null;
  pending: boolean;
  onClose: () => void;
  onSaveLabel: (account: Account, label: string) => void;
  onRevoke: (account: Account) => void;
  onLinkCatalog: (account: Account) => void;
}) {
  const { t, i18n } = useTranslation();
  const [label, setLabel] = useState('');
  useEffect(() => { setLabel(account?.label ?? ''); }, [account]);
  if (!account) return null;
  const view = credentialView(account.credential, Date.now());
  const locale = i18n.language || 'zh';
  const dirty = label.trim() !== (account.label ?? '');
  return (
    <Modal
      open
      onClose={onClose}
      title={`${t('账号设置')} · ${displayName(account)}`}
      size="md"
      disabledClose={pending}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={pending}>{t('关闭')}</Button>
          <Button loading={pending} disabled={!dirty || pending} onClick={() => onSaveLabel(account, label)}>
            {t('保存备注名')}
          </Button>
        </>
      }
    >
      <div className="pa-settings">
        <label className="pa-field">
          <span>{t('备注名（可选，仅用于展示，不参与路由或凭据）')}</span>
          <input
            className="pa-input"
            value={label}
            maxLength={64}
            disabled={pending}
            placeholder={sourceLabel(account.source_lock)}
            onChange={event => setLabel(event.target.value)}
          />
          <small className="pa-muted">{t('留空即清除备注名。')}</small>
        </label>

        <dl className="pa-row-detail">
          <div><dt>{t('来源')}</dt><dd>{sourceLabel(account.source_lock)}</dd></div>
          <div><dt>{t('渠道 · 提供商')}</dt><dd>{account.channel_id} · {account.provider}</dd></div>
          <div><dt>{t('租户')}</dt><dd>{account.tenant_id}</dd></div>
          <div><dt>{t('修订号与代次')}</dt><dd>{account.revision} / {account.generation}</dd></div>
          <div><dt>{t('原包摘要 SHA-256')}</dt><dd><code>{account.source_lock.archive_sha256}</code></dd></div>
          <div><dt>{t('账号 ID')}</dt><dd><code>{account.id}</code></dd></div>
          <div><dt>{t('凭据')}</dt><dd>{view.kind === 'absent'
            ? t('尚未保存')
            : `${t('服务端保管 · 版本 {{version}}', { version: view.version })} · ${formatDateTime(view.updatedAtMs, locale)}`}</dd></div>
          <div><dt>{t('模型目录')}</dt><dd>{account.pre_enroll_account_id
            ? <a className="pa-link" href={`/channels?tab=plugin-accounts&account=${encodeURIComponent(account.pre_enroll_account_id)}&fromProvider=${encodeURIComponent(account.id)}`}>{t('查看审核模型')}</a>
            : t('未关联')}</dd></div>
        </dl>

        <div className="pa-login-actions">
          {!account.pre_enroll_account_id && account.status !== 'revoked' && account.login_session?.phase !== 'pending' && (
            <Button size="sm" variant="outline" disabled={pending} onClick={() => onLinkCatalog(account)}>
              {t('创建并关联模型目录')}
            </Button>
          )}
          {account.status !== 'revoked' && (
            <Button size="sm" variant="danger" disabled={pending} onClick={() => onRevoke(account)}>
              {t('撤销上游账号')}
            </Button>
          )}
        </div>
        <p className="pa-muted">{t('启用 / 停用开关在表格「状态」列；登录与续期在「操作」列。')}</p>
      </div>
    </Modal>
  );
}
