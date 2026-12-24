import { useTranslation } from 'react-i18next';
import AccountRpmPolicy from '../AccountRpmPolicy';
import type { Account } from '../types';
import type { SettingsDraft } from './draft';
import { ensureSettingsI18n } from './settingsI18n';

export default function LimiterRpmPane({
  account,
  draft,
  onChange,
  disabled,
  errors,
  onSaving,
}: {
  account: Account;
  draft: SettingsDraft;
  onChange: (patch: Partial<SettingsDraft>) => void;
  disabled: boolean;
  errors: Partial<Record<string, string>>;
  onSaving: (busy: boolean) => void;
}) {
  const { t } = useTranslation();
  ensureSettingsI18n();
  return (
    <div className="pa-settings">
      <section className="pa-field-group" aria-label={t('RPM 限流（每分钟出站）')}>
        <h3 style={{ margin: '0 0 4px', fontSize: 13 }}>{t('RPM 限流（每分钟出站）')}</h3>
        <p className="pa-muted">{t('以下 RPM 上限与等待秒数保存在账号配置中（0 = 不限 / 不等待）；与原生插件执行器的 rpm-policy 策略相互独立。')}</p>
        <label className="pa-field">
          <span>{t('每分钟请求上限（maxRpm）')}</span>
          <input
            className="pa-input"
            type="number"
            min={0}
            step={1}
            value={draft.maxRpm}
            disabled={disabled}
            aria-label={t('每分钟请求上限（maxRpm）')}
            onChange={event => onChange({ maxRpm: event.target.value })}
          />
          {errors.maxRpm && <small role="alert" className="pa-dirty-hint">{t(errors.maxRpm)}</small>}
        </label>
        <label className="pa-field">
          <span>{t('RPM 等待秒数（rpmWaitSeconds）')}</span>
          <input
            className="pa-input"
            type="number"
            min={0}
            step={1}
            value={draft.rpmWaitSeconds}
            disabled={disabled}
            aria-label={t('RPM 等待秒数（rpmWaitSeconds）')}
            onChange={event => onChange({ rpmWaitSeconds: event.target.value })}
          />
          <small className="pa-muted">{t('0 表示不限制 RPM 或不额外等待。')}</small>
          {errors.rpmWaitSeconds && <small role="alert" className="pa-dirty-hint">{t(errors.rpmWaitSeconds)}</small>}
        </label>
      </section>
      <AccountRpmPolicy
        key={JSON.stringify([account.id, account.revision, account.generation, account.tenant_id])}
        account={account}
        disabled={disabled}
        onSaving={onSaving}
      />
      <p className="pa-muted">{t('统计原生插件对话的出站尝试，每次重试单独计数；超限直接拒绝，不排队。这不是当前连接数。')}</p>
    </div>
  );
}
