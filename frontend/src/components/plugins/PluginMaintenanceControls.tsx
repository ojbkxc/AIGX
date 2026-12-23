import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '../../lib/format';
import Button from '../ui/Button';

const scopes = {
  nativeDirectory: '原生目录检查',
  magpieCatalog: '喜鹊清单刷新',
  magpieInstalled: '已安装脚本更新检查',
} as const;

export type MaintenanceScope = keyof typeof scopes;
type Preference = { enabled: boolean; schedule: string; nextAt?: string };
type Result = {
  outcome: 'success' | 'failure' | 'skipped' | 'running' | 'interrupted' | 'partial';
  at: string;
  reason?: 'timeout' | 'unavailable';
};

export type MaintenanceControlsProps = {
  magpiePlan?: { enabled: boolean; intervalMinutes: number; nextAt?: string;
    setEnabled?: (enabled: boolean) => void; pending?: boolean };
  preferences?: Partial<Record<MaintenanceScope, Preference>>;
  results?: Partial<Record<MaintenanceScope, Result>>;
  actions?: Partial<Record<MaintenanceScope, {
    setEnabled?: (enabled: boolean) => void;
    retry?: () => void;
    pending?: boolean;
  }>>;
};

const scopeKeys = ['nativeDirectory', 'magpieCatalog', 'magpieInstalled'] as const;

function formatTimeText(value: string, lang?: string): string {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? formatDateTime(ms, lang) : value;
}

export function PluginMaintenanceControls({ preferences, results, actions, magpiePlan }: MaintenanceControlsProps) {
  const { t, i18n } = useTranslation();
  const id = useId();
  return <div className="grid gap-3 lg:grid-cols-3">
    {magpiePlan && <section aria-labelledby={id + 'magpie-plan'} className="space-y-2 rounded-lg border p-3 lg:col-span-3">
      <h3 id={id + 'magpie-plan'}>{t('Magpie 目录与已安装版本检查计划')}</h3>
      <p>{t('自动执行')}：{t(magpiePlan.enabled ? '已启用' : '已停用')}</p>
      {Number.isSafeInteger(magpiePlan.intervalMinutes) && magpiePlan.intervalMinutes > 0 &&
        <p>{t('间隔（分钟）')}：{magpiePlan.intervalMinutes}</p>}
      {magpiePlan.enabled && magpiePlan.nextAt && <p>{t('下次执行')}：<time dateTime={magpiePlan.nextAt}>{formatTimeText(magpiePlan.nextAt, i18n?.language)}</time></p>}
      {magpiePlan.setEnabled && <Button size="sm" variant="secondary" disabled={magpiePlan.pending}
        onClick={() => magpiePlan.setEnabled?.(!magpiePlan.enabled)}>{t(magpiePlan.enabled ? '停用自动执行' : '启用自动执行')}</Button>}
    </section>}
    {scopeKeys.map(scope => {
      const preference = preferences?.[scope];
      const result = results?.[scope];
      const action = actions?.[scope];
      const setEnabled = action?.setEnabled;
      return <section key={scope} aria-labelledby={id + scope} className="min-w-0 space-y-2 rounded-lg border p-3">
        <h3 id={id + scope} className="font-semibold">{t(scopes[scope])}</h3>
        {magpiePlan && scope !== 'nativeDirectory' ? <p>{t('使用 Magpie 共享检查计划')}</p> : preference ? <>
          <p>{t('自动执行')}：{t(preference.enabled ? '已启用' : '已停用')}</p>
          <p className="break-words">{t('执行计划')}：{preference.schedule}</p>
          {preference.enabled && preference.nextAt && <p>{t('下次执行')}：<time dateTime={preference.nextAt}>{formatTimeText(preference.nextAt, i18n?.language)}</time></p>}
          {setEnabled && <Button size="sm" variant="secondary" disabled={action?.pending}
            onClick={() => setEnabled(!preference.enabled)}>{t(preference.enabled ? '停用自动执行' : '启用自动执行')}</Button>}
        </> : <p>{t('当前部署不提供该项自动维护')}</p>}
        {result && <>
          <p>{t('最近执行结果')}：{t(
            result.outcome === 'success' ? '成功'
              : result.outcome === 'failure' ? '失败'
                : result.outcome === 'skipped' ? '全部跳过'
                  : result.outcome === 'running' ? '执行中…'
                    : result.outcome === 'interrupted' ? '执行中断' : '部分失败',
          )} · <time dateTime={result.at}>{formatTimeText(result.at, i18n?.language)}</time></p>
          {result.outcome === 'failure' && result.reason && <p>{t(result.reason === 'timeout' ? '请求超时' : '服务暂不可用')}</p>}
          {result.outcome === 'failure' && action?.retry && <Button size="sm" variant="secondary"
            disabled={action.pending} onClick={action.retry}>{t('重试')}</Button>}
        </>}
      </section>;
    })}
  </div>;
}
