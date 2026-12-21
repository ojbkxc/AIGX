import { useTranslation } from 'react-i18next';
import type { TaskPluginDraft } from '../../api/taskPlugins';
import { Badge, Button, Modal } from '../../components/ui';
import { formatTaskDateTime } from './scheduledUtils';

export type ScheduledDraftVersionsDialogProps = {
  draft: TaskPluginDraft | null;
  busy: boolean;
  onActivate: (draft: TaskPluginDraft, version: string) => void;
  onDelete: (draft: TaskPluginDraft, version: string) => void;
  onExport: (draft: TaskPluginDraft, version: string) => void;
  onClose: () => void;
};

/**
 * 停用草稿的版本管理弹窗：查看每个版本（修订号、sha256、更新时间、操作人），
 * 切换当前版本、导出指定版本、删除指定版本（最后一个版本后端返回 409）。
 * 草稿切换版本不会影响插件中心已审批安装的版本，也不会让草稿变为可运行。
 */
export default function ScheduledDraftVersionsDialog({
  draft,
  busy,
  onActivate,
  onDelete,
  onExport,
  onClose,
}: ScheduledDraftVersionsDialogProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const lang = i18n?.language;
  const versions = draft?.versions ?? [];

  return (
    <Modal
      open={draft !== null}
      onClose={() => { if (!busy) onClose(); }}
      title={draft ? `${t('版本管理')} · ${draft.name || draft.id}` : t('版本管理')}
      size="lg"
      disabledClose={busy}
      footer={<Button variant="outline" size="sm" disabled={busy} onClick={onClose}>{t('完成')}</Button>}
    >
      {draft ? (
        <div className="scheduled-versions">
          <div className="scheduled-versions-head">
            <code className="scheduled-meta">{draft.id}</code>
            <Badge tone="warning">{t('草稿 · 未批准 · 不可运行')}</Badge>
            <span className="scheduled-meta">
              {t('当前版本 v{{version}} · 修订 {{revision}}', {
                version: draft.activeVersion,
                revision: draft.revision,
              })}
            </span>
          </div>
          <p className="scheduled-hint">
            {t('切换版本只改变草稿当前版本；已审批启用的插件版本仍由插件中心管理，草稿永远不会被调度运行。')}
          </p>
          <div className="scheduled-versions-list">
            {versions.map((entry) => (
              <div key={entry.version} className="scheduled-version-row" data-testid="scheduled-draft-version">
                <div className="scheduled-version-info">
                  <Badge tone={entry.active ? 'info' : 'neutral'}>v{entry.version}</Badge>
                  {entry.active ? <Badge tone="success">{t('当前版本')}</Badge> : null}
                  <span className="scheduled-meta">
                    {t('修订 {{revision}}', { revision: entry.revision })}
                  </span>
                  <code className="scheduled-meta" title={entry.sha256}>{entry.sha256.slice(0, 12)}</code>
                  <span className="scheduled-meta">
                    {t('更新于 {{time}}', { time: formatTaskDateTime(entry.updatedAt, lang) })}
                  </span>
                  {entry.updatedBy ? (
                    <span className="scheduled-meta">{t('操作人：{{by}}', { by: entry.updatedBy })}</span>
                  ) : null}
                </div>
                <div className="scheduled-version-actions">
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy || entry.active}
                    title={entry.active ? t('已是当前版本') : undefined}
                    onClick={() => onActivate(draft, entry.version)}
                  >
                    {t('设为当前')}
                  </Button>
                  <Button size="xs" variant="ghost" disabled={busy} onClick={() => onExport(draft, entry.version)}>
                    {t('导出')}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy || versions.length <= 1}
                    title={versions.length <= 1 ? t('不能删除草稿的最后一个版本；如需移除请删除整个草稿') : undefined}
                    onClick={() => onDelete(draft, entry.version)}
                  >
                    {t('删除版本')}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
