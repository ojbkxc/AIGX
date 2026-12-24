import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../../components/ui/Button';
import { apiExport } from './apiAccess';
import { displayName } from '../mappers';
import type { Account } from '../types';
import { downloadJson } from './download';
import { ensureSettingsI18n, translateWithVars } from './settingsI18n';

export default function ExportSettingsPane({
  account,
  dirty,
  disabled,
  onExportCallback,
  onReveal,
}: {
  account: Account;
  dirty: boolean;
  disabled: boolean;
  onExportCallback?: (account: Account) => void;
  onReveal: () => void;
}) {
  const { t } = useTranslation();
  ensureSettingsI18n();
  const [confirmExport, setConfirmExport] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const exportFn = apiExport('exportAccountFiles');

  const runExport = async () => {
    if (!exportFn || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await exportFn(new AbortController().signal, { id: account.id });
      downloadJson(`aigx-account-${account.id}.json`, result);
      const missing = result.accounts.filter(item => item.credential === null).length;
      setNotice({
        ok: true,
        text: missing > 0
          ? t('已导出账号文件；该账号当前没有可导出的凭据。')
          : translateWithVars(t, '已导出 {{n}} 个账号文件。', { n: result.accounts.length }),
      });
      setConfirmExport(false);
    } catch (error) {
      setNotice({
        ok: false,
        text: translateWithVars(t, '导出失败：{{message}}', { message: error instanceof Error ? error.message : String(error) }),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="pa-settings" aria-label={t('导出')}>
      <h3 style={{ margin: 0, fontSize: 13 }}>{t('导出账号文件')}</h3>
      <dl className="pa-row-detail">
        <div><dt>{t('账号元数据导出')}</dt><dd>{t('可用：在账号列表勾选后，用批量条上的「导出已选账号信息（不含凭据）」')}</dd></div>
        <div><dt>{t('服务端导出接口')}</dt><dd>{t('可用：导出单个账号文件（含服务端已保存的凭据，需确认后下载 JSON）')}</dd></div>
        <div><dt>{t('查看凭据')}</dt><dd>{t('可用：在「凭据」页查看并下载服务端保存的凭据明文')}</dd></div>
      </dl>

      <div className="pa-login-actions">
        {exportFn && (
          <Button type="button" size="sm" variant="outline" disabled={disabled || busy} onClick={() => setConfirmExport(true)}>
            {busy ? t('导出中…') : t('导出账号')}
          </Button>
        )}
        {onExportCallback && (
          <Button type="button" size="sm" variant="ghost" disabled={disabled || busy} onClick={() => onExportCallback(account)}>
            {t('在列表页导出账号')}
          </Button>
        )}
        <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={onReveal}>{t('查看凭据')}</Button>
      </div>

      {confirmExport && (
        <div role="group" aria-label={t('导出账号')} style={{ display: 'grid', gap: 6 }}>
          <p>{t('确认导出此账号的服务端凭据文件？下载的 JSON 包含可用于登录的凭证。')}</p>
          <strong>{displayName(account)}</strong> · <code>{account.id}</code>
          <div className="pa-login-actions">
            <Button type="button" size="sm" disabled={busy || dirty} onClick={() => void runExport()}>
              {busy ? t('导出中…') : t('导出')}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmExport(false)}>{t('取消')}</Button>
          </div>
        </div>
      )}

      {!exportFn && !onExportCallback && <p className="pa-muted">{t('当前环境不支持导出接口，请前往「凭据」页使用查看凭据下载。')}</p>}
      {notice && (notice.ok ? <p role="status">{notice.text}</p> : <p role="alert">{notice.text}</p>)}
      <p className="pa-muted">{t('导出文件包含登录凭证，可直接用于登录。请妥善保管，不要外传或上传到公共位置。')}</p>
    </section>
  );
}
