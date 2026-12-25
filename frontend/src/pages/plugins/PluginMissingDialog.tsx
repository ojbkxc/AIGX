/**
 * 缺失插件横幅与恢复弹窗（对齐 A2A plugins-missing.tsx）。
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Modal } from '../../components/ui';
import {
  removeMissingPluginAccounts,
  type MissingPluginItem,
  type MissingPluginsPayload,
} from '../../api/pluginExtras';

export function PluginMissingBanner({
  missing,
  onOpen,
}: {
  missing: MissingPluginsPayload;
  onOpen: () => void;
}): JSX.Element | null {
  const { t } = useTranslation();
  if (missing.items.length === 0) return null;
  return (
    <div className="plugins-missing-banner" role="alert" data-testid="plugin-missing-banner">
      <span>
        {t('{{count}} 个插件缺失或已停用，{{accounts}} 个关联账号暂不可用', {
          count: missing.items.length,
          accounts: missing.totalAccounts,
        })}
      </span>
      <Button size="xs" variant="outline" onClick={onOpen}>
        {t('补全缺失插件')}
      </Button>
    </div>
  );
}

export function PluginMissingDialog({
  open,
  missing,
  onClose,
  onInstallPlugin,
  onReload,
}: {
  open: boolean;
  missing: MissingPluginsPayload;
  onClose: () => void;
  onInstallPlugin: (pluginId: string) => void;
  onReload: () => void;
}): JSX.Element | null {
  const { t } = useTranslation();
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'status' | 'alert'; text: string } | null>(null);

  if (!open) return null;

  const handleRemove = (item: MissingPluginItem) => {
    if (removingId) return;
    setRemovingId(item.pluginId);
    setFeedback(null);
    removeMissingPluginAccounts(item.pluginId).then(
      (res) => {
        setConfirmId(null);
        setFeedback({ tone: 'status', text: t('已移除 {{count}} 个不可用账号。', { count: res.removed }) });
        onReload();
      },
      () => {
        setConfirmId(null);
        setFeedback({ tone: 'alert', text: t('移除关联账号失败，请稍后重试。') });
      },
    ).finally(() => setRemovingId(null));
  };

  return (
    <Modal open onClose={onClose} title={t('补全缺失插件')} size="md">
      <div className="plugins-more" data-testid="plugin-missing-dialog">
        {feedback && (
          <p role={feedback.tone} className={feedback.tone === 'alert' ? 'plugins-detail-note' : 'form-hint'} style={{ margin: 0 }}>
            {feedback.text}
          </p>
        )}
        {missing.items.length === 0 ? (
          <p className="form-hint" role="status">{t('当前没有缺失或已停用插件关联的账号。')}</p>
        ) : (
          <ul className="plugins-source-list">
            {missing.items.map((item) => (
              <li key={item.pluginId} className="plugins-source-item">
                <div className="plugins-source-head">
                  <div className="plugins-badges">
                    <strong>{item.pluginId}</strong>
                    <Badge tone={item.reason === 'disabled' ? 'warning' : 'danger'}>
                      {item.reason === 'disabled' ? t('已停用') : t('未安装')}
                    </Badge>
                    <Badge tone="neutral">{t('{{count}} 个账号', { count: item.accountCount })}</Badge>
                  </div>
                  <div className="plugins-badges">
                    <Button size="xs" variant="primary" onClick={() => { onClose(); onInstallPlugin(item.pluginId); }}>
                      {item.reason === 'disabled' ? t('去启用') : t('去安装')}
                    </Button>
                    {confirmId === item.pluginId ? (
                      <>
                        <Button size="xs" variant="danger" loading={removingId === item.pluginId} onClick={() => handleRemove(item)}>
                          {t('确认移除账号')}
                        </Button>
                        <Button size="xs" variant="ghost" disabled={removingId !== null} onClick={() => setConfirmId(null)}>
                          {t('取消')}
                        </Button>
                      </>
                    ) : (
                      <Button size="xs" variant="ghost" disabled={removingId !== null} onClick={() => setConfirmId(item.pluginId)}>
                        {t('移除账号')}
                      </Button>
                    )}
                  </div>
                </div>
                {item.providerIds.length > 0 && (
                  <p className="form-hint" style={{ margin: 0 }}>
                    {t('关联提供商：{{providers}}', { providers: item.providerIds.join(', ') })}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}
