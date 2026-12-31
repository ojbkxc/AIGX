/**
 * 单插件启动与运行器诊断弹窗（对齐 A2A PluginStartupDialog）。
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Modal } from '../../components/ui';
import { reloadPlugin, type PluginStartupItem } from '../../api/pluginExtras';

export function PluginStartupDialog({
  pluginId,
  name,
  item,
  onClose,
  onReloaded,
}: {
  pluginId: string;
  name: string;
  item?: PluginStartupItem;
  onClose: () => void;
  onReloaded: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [reloading, setReloading] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'status' | 'alert'; text: string } | null>(null);

  const handleReload = () => {
    if (reloading) return;
    setReloading(true);
    setFeedback(null);
    reloadPlugin(pluginId).then(
      (res) => {
        if (res.reloaded) {
          setFeedback({
            tone: 'status',
            text: res.runner_attached && res.runtime_authorized
              ? t('插件已重载且运行器已就绪。')
              : t('插件已重载，但运行器尚未就绪。'),
          });
        } else {
          setFeedback({
            tone: 'alert',
            text: res.error ? t('重载失败：{{error}}', { error: res.error }) : t('重载失败。'),
          });
        }
        onReloaded();
      },
      () => {
        setFeedback({ tone: 'alert', text: t('重载插件运行器请求失败。') });
      },
    ).finally(() => setReloading(false));
  };

  return (
    <Modal open onClose={onClose} title={t('加载诊断：{{name}}', { name })} size="sm">
      <dl className="plugins-detail-grid" data-testid="plugin-startup-dialog">
        <div><dt>{t('插件标识')}</dt><dd><code>{pluginId}</code></dd></div>
        <div><dt>{t('运行状态')}</dt><dd><Badge tone={item?.ready ? 'success' : item?.error ? 'danger' : 'warning'}>{item?.state ?? t('未确认')}</Badge></dd></div>
        <div><dt>{t('版本')}</dt><dd>{item?.version ? `v${item.version}` : '—'}</dd></div>
        <div><dt>{t('类型')}</dt><dd>{item?.family || '—'}</dd></div>
        <div><dt>{t('活跃租约')}</dt><dd>{item?.activeLeases ?? '—'}</dd></div>
        <div><dt>{t('连续失败次数')}</dt><dd>{item?.consecutiveFailures ?? '—'}</dd></div>
      </dl>

      {item?.error && (
        <p className="plugins-detail-note" role="alert">
          {t('最近错误：{{error}}', { error: item.error })}
        </p>
      )}
      {feedback && (
        <p role={feedback.tone} className={feedback.tone === 'alert' ? 'plugins-detail-note' : 'form-hint'}>
          {feedback.text}
        </p>
      )}

      <div className="plugins-detail-actions">
        <Button variant="primary" size="sm" loading={reloading} onClick={handleReload}>
          {t('重载运行器')}
        </Button>
        <Button variant="outline" size="sm" onClick={onClose}>
          {t('关闭')}
        </Button>
      </div>
    </Modal>
  );
}
