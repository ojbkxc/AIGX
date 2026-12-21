import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Modal } from '../../components/ui';

export type ExportDialogState = {
  title: string;
  filename: string;
  content: string;
  meta?: string;
  notice?: string;
};

export type ScheduledExportDialogProps = {
  state: ExportDialogState | null;
  onClose: () => void;
};

/**
 * 导出预览弹窗（任务脚本与调度模板共用）：只展示服务端返回的导出文本，
 * 支持复制与下载；不含任务参数、密钥或运行结果（由后端保证）。
 */
export default function ScheduledExportDialog({ state, onClose }: ScheduledExportDialogProps): JSX.Element {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    if (!state) return;
    try {
      await navigator.clipboard.writeText(state.content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  const handleDownload = () => {
    if (!state || typeof document === 'undefined') return;
    const blob = new Blob([state.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = state.filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <Modal
      open={state !== null}
      onClose={onClose}
      title={state?.title || t('导出内容')}
      size="lg"
      footer={(
        <div className="scheduled-dialog-footer">
          <span className="scheduled-footer-spacer" />
          <Button variant="outline" size="sm" onClick={onClose}>{t('关闭')}</Button>
          <Button variant="outline" size="sm" onClick={() => void handleCopy()}>
            {copied ? t('已复制') : t('复制内容')}
          </Button>
          <Button size="sm" onClick={handleDownload}>{t('下载文件')}</Button>
        </div>
      )}
    >
      {state ? (
        <div className="scheduled-export-dialog">
          <div className="scheduled-export-head">
            <code className="scheduled-meta">{state.filename}</code>
            {state.meta ? <span className="scheduled-meta">{state.meta}</span> : null}
          </div>
          {state.notice ? <p className="scheduled-hint">{state.notice}</p> : null}
          <pre className="scheduled-export-content" data-testid="scheduled-export-content">{state.content}</pre>
        </div>
      ) : null}
    </Modal>
  );
}
