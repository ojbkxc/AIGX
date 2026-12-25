/**
 * 更新日志弹窗（对齐 A2A plugins-notes.tsx）。
 */
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ExternalLink } from 'lucide-react';
import { Badge, Button, Modal } from '../../components/ui';

export type PluginNotesValue = {
  name: string;
  version: string;
  notes?: string | null;
  page?: string | null;
  prerelease?: boolean;
};

export function PluginNotesDialog({
  value,
  onClose,
}: {
  value: PluginNotesValue | null;
  onClose: () => void;
}): JSX.Element | null {
  const { t } = useTranslation();
  if (!value) return null;
  const trimmed = (value.notes ?? '').trim();
  const safePage = value.page && /^https?:\/\//i.test(value.page) ? value.page : null;

  return (
    <Modal
      open
      onClose={onClose}
      title={
        <span className="plugins-inline-identity">
          <span>{value.name}</span>
          {value.version && <Badge tone="neutral">v{value.version}</Badge>}
          {value.prerelease && <Badge tone="warning">{t('beta 版')}</Badge>}
        </span>
      }
      size="md"
    >
      <div className="plugins-notes-body" data-testid="plugin-notes-dialog">
        {trimmed ? (
          <div className="plugins-notes-md">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{trimmed}</ReactMarkdown>
          </div>
        ) : (
          <p className="form-hint">{t('暂无该版本的更新日志说明。')}</p>
        )}
      </div>
      <div className="plugins-detail-actions">
        {safePage && (
          <a
            className="btn btn-outline btn-sm"
            href={safePage}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t('查看发布页面')}
            <ExternalLink size={13} aria-hidden="true" />
          </a>
        )}
        <Button variant="outline" size="sm" onClick={onClose}>
          {t('关闭')}
        </Button>
      </div>
    </Modal>
  );
}
