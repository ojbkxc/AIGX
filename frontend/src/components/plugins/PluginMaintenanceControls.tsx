import { useId } from 'react';
import { useTranslation } from 'react-i18next';

const scopes = {
  nativeDirectory: 'A2A 原生插件目录检查',
  magpieCatalog: 'Magpie 插件目录刷新',
  magpieInstalled: 'Magpie 已安装版本检查',
} as const;

export type MaintenanceScope = keyof typeof scopes;
type Preference = { enabled: boolean; schedule: string; nextAt?: string };
type Result =
  | { outcome: 'success'; at: string }
  | { outcome: 'failure'; at: string; reason?: 'timeout' | 'unavailable' };

export type MaintenanceControlsProps = {
  preferences?: Partial<Record<MaintenanceScope, Preference>>;
  results?: Partial<Record<MaintenanceScope, Result>>;
  actions?: Partial<Record<MaintenanceScope, {
    setEnabled?: (enabled: boolean) => void;
    retry?: () => void;
    pending?: boolean;
  }>>;
};

const scopeKeys = ['nativeDirectory', 'magpieCatalog', 'magpieInstalled'] as const;

export function PluginMaintenanceControls({ preferences, results, actions }: MaintenanceControlsProps) {
  const { t } = useTranslation();
  const id = useId();
  return <div className="grid gap-3 lg:grid-cols-3">
    {scopeKeys.map(scope => {
      const preference = preferences?.[scope];
      const result = results?.[scope];
      const action = actions?.[scope];
      const setEnabled = action?.setEnabled;
      return <section key={scope} aria-labelledby={id + scope} className="min-w-0 space-y-2 rounded-lg border p-3">
        <h3 id={id + scope} className="font-semibold">{t(scopes[scope])}</h3>
        {preference ? <>
          <p>{t('自动执行')}：{t(preference.enabled ? '已启用' : '已停用')}</p>
          <p className="break-words">{t('执行计划')}：{preference.schedule}</p>
          {preference.enabled && preference.nextAt && <p>{t('下次执行')}：<time dateTime={preference.nextAt}>{preference.nextAt}</time></p>}
          {setEnabled && <button type="button" className="rounded border px-2 py-1" disabled={action?.pending}
            onClick={() => setEnabled(!preference.enabled)}>{t(preference.enabled ? '停用自动执行' : '启用自动执行')}</button>}
        </> : <p>{t('自动执行设置不可用')}</p>}
        {result && <>
          <p>{t('最近执行结果')}：{t(result.outcome === 'success' ? '成功' : '失败')} · <time dateTime={result.at}>{result.at}</time></p>
          {result.outcome === 'failure' && result.reason && <p>{t(result.reason === 'timeout' ? '请求超时' : '服务暂不可用')}</p>}
          {result.outcome === 'failure' && action?.retry && <button type="button" className="rounded border px-2 py-1"
            disabled={action.pending} onClick={action.retry}>{t('重试')}</button>}
        </>}
      </section>;
    })}
  </div>;
}
