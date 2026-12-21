import { useTranslation } from 'react-i18next';
import type { TaskJob } from '../../api/taskPlugins';
import { Button, Modal } from '../../components/ui';

export type ScheduledJobDeleteDialogProps = {
  target: TaskJob | null;
  onClose: () => void;
  onConfirm: () => void;
};

/** A2A v3.7.4 `TaskJobDeleteDialog` 1:1：删除确认（加密参数、登录态与运行日志一并清除）。 */
export default function ScheduledJobDeleteDialog({
  target,
  onClose,
  onConfirm,
}: ScheduledJobDeleteDialogProps): JSX.Element {
  const { t } = useTranslation();
  return (
    <Modal
      open={target !== null}
      onClose={onClose}
      title={t('删除定时任务')}
      size="sm"
      footer={(
        <>
          <Button variant="outline" onClick={onClose}>{t('取消')}</Button>
          <Button variant="danger" onClick={onConfirm}>{t('确认删除')}</Button>
        </>
      )}
    >
      <p style={{ margin: 0, fontSize: '0.85rem', lineHeight: 1.6 }}>
        {t('确定删除任务「{{name}}」吗？它的加密参数、登录态缓存与运行日志都会一并清除，且无法恢复。', {
          name: target?.name || '',
        })}
      </p>
    </Modal>
  );
}
