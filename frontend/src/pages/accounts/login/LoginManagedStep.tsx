import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../../components/ui/Button';
import type { LoginManagedStep as ManagedStepData } from '../types';

export default function LoginManagedStep({
  managed,
  disabled,
  onSave,
}: {
  managed: ManagedStepData;
  disabled?: boolean;
  onSave?: () => void;
}) {
  const { t } = useTranslation();
  const [elapsedMs, setElapsedMs] = useState(0);
  const [savingClicked, setSavingClicked] = useState(false);

  useEffect(() => {
    setElapsedMs(0);
    if (managed.state !== 'saving') setSavingClicked(false);
    if (!managed.remaining_ms || managed.remaining_ms <= 0) return;
    const start = Date.now();
    const timer = window.setInterval(() => {
      const next = Date.now() - start;
      setElapsedMs(next);
      if (next >= (managed.remaining_ms ?? 0)) window.clearInterval(timer);
    }, 500);
    return () => window.clearInterval(timer);
  }, [managed.state, managed.remaining_ms]);

  const remainingSec = managed.remaining_ms
    ? Math.max(0, Math.ceil((managed.remaining_ms - elapsedMs) / 1000))
    : undefined;

  const stateLabels: Record<ManagedStepData['state'], string> = {
    preparing: t('正在准备托管登录环境…'),
    ready: t('托管登录已就绪，请完成验证后点击保存'),
    processing: t('正在处理托管登录状态…'),
    saving: t('正在保存登录凭证…'),
    saved: t('登录凭证已保存'),
    unconfirmed: t('未能确认登录结果，请先检查账号列表避免重复保存'),
  };

  const canClickSave = !disabled && !savingClicked && (managed.can_save ?? managed.state === 'ready')
    && managed.state !== 'saving' && managed.state !== 'saved';

  return (
    <div className="pa-managed-step" data-managed-state={managed.state}>
      <p role="status" className="pa-managed-status">
        {managed.message || stateLabels[managed.state]}
      </p>
      {remainingSec !== undefined && managed.state !== 'saved' && (
        <p className="pa-login-hint">{t('剩余有效时间：{{n}}s', { n: remainingSec })}</p>
      )}
      {managed.state === 'unconfirmed' && (
        <p role="alert" className="pa-login-hint">
          {t('保存操作已提交但未收到确认回执，为防止重复创建账号，请刷新账号列表确认结果。')}
        </p>
      )}
      {onSave && (managed.state === 'ready' || managed.state === 'unconfirmed') && (
        <Button
          size="sm"
          disabled={!canClickSave}
          onClick={() => {
            if (!canClickSave) return;
            setSavingClicked(true);
            onSave();
          }}
        >
          {managed.state === 'unconfirmed' ? t('重试保存') : t('确认并保存凭证')}
        </Button>
      )}
    </div>
  );
}
