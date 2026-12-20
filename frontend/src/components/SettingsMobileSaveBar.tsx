import { useTranslation } from 'react-i18next';

export type MobileSaveAction = {
  key: string;
  /** 按钮文案（动作名，如「保存使用限额」）；不覆盖页面既有「保存更改」按钮。 */
  label: string;
  onSave: () => void;
  busy?: boolean;
  disabled?: boolean;
};

/**
 * 移动端底部固定保存栏：只在当前存在可保存的未保存改动时渲染（调用方传空数组即不渲染）。
 * 桌面端由 CSS 隐藏；页面通过 `.settings-page--dirty` 增加底部留白，避免遮挡最后一张卡片。
 */
export default function SettingsMobileSaveBar({ actions }: { actions: readonly MobileSaveAction[] }): JSX.Element | null {
  const { t } = useTranslation();
  if (!actions.length) return null;
  return (
    <div className="settings-mobile-savebar" role="region" aria-label={t('移动端保存栏')}>
      <div className="settings-mobile-savebar-info">
        <strong>{t('有未保存的改动')}</strong>
        <span className="form-hint">
          {actions.length > 1 ? t('{{n}} 项待保存', { n: actions.length }) : actions[0].label}
        </span>
      </div>
      <div className="settings-mobile-savebar-actions">
        {actions.map((action) => (
          <button
            key={action.key}
            type="button"
            className="btn btn-primary btn-sm"
            onClick={action.onSave}
            disabled={action.disabled || action.busy}
          >
            {action.busy ? t('保存中...') : action.label}
          </button>
        ))}
      </div>
    </div>
  );
}
