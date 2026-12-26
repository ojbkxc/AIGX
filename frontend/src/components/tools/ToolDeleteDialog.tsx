import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { useToast } from '../Toast';
import { Badge, Button, FormDialog } from '../ui';
import type { ToolInstallOutcome, ToolServiceItem } from '../../types';

interface ToolDeleteDialogProps {
  service: ToolServiceItem;
  onClose: () => void;
  onDeleted: () => void;
}

export default function ToolDeleteDialog({ service, onClose, onDeleted }: ToolDeleteDialogProps): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const [uninstallClients, setUninstallClients] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [outcomes, setOutcomes] = useState<ToolInstallOutcome[] | null>(null);

  const label = service.name || service.id;

  const submit = async (): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      const res = service.protocol === 'mcp'
        ? await api.deleteCustomMcp(service.id, uninstallClients)
        : await api.deleteCustomSkill(service.id, uninstallClients);
      const results = res.uninstall_results ?? [];
      const failed = results.filter((r) => !r.ok);
      onDeleted();
      if (failed.length) {
        setOutcomes(results);
        setError(t('条目已删除，但有 {{count}} 个客户端的卸载失败，请手动检查。', { count: failed.length }));
      } else {
        addToast(t('已删除自定义服务'));
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormDialog
      open
      onClose={onClose}
      title={t('删除自定义服务')}
      size="sm"
      onSubmit={submit}
      saving={busy}
      error={error}
      footer={
        <>
          <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>{t('关闭')}</Button>
          {!outcomes && <Button variant="danger" size="sm" onClick={() => void submit()} disabled={busy}>{t('删除')}</Button>}
        </>
      }
    >
      <div className="form-group">
        <p>{t('确定删除「{{name}}」吗？此操作会删除网关保存的定义与本地包。', { name: label })}</p>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <input
            type="checkbox"
            checked={uninstallClients}
            onChange={(e) => setUninstallClients(e.target.checked)}
            disabled={busy || outcomes !== null}
          />
          {t('同时从已接入客户端移除')}
        </label>
      </div>
      {outcomes && (
        <div className="form-group">
          <label>{t('客户端卸载回执')}</label>
          {outcomes.map((o) => (
            <div key={o.clientId} style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 4 }}>
              <span>{o.label}</span>
              {o.ok ? <Badge tone="success">{t('已移除')}</Badge> : <span className="form-hint">{o.error || t('失败')}</span>}
            </div>
          ))}
        </div>
      )}
    </FormDialog>
  );
}
