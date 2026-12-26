/**
 * 当前网关实时包兼容性区块（对接 `GET /api/plugins/compatibility`）。
 * 与 plugin-compatibility.json 静态证据快照分开展示，绝不混淆实时结果与文档快照。
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  getLivePluginCompatibility,
  type LiveCompatibilityReport,
} from '../../api/localInstall';
import { Badge, Button, Card } from '../ui';

type LoadState =
  | { kind: 'loading' }
  | { kind: 'ready'; report: LiveCompatibilityReport }
  | { kind: 'error'; message: string };

export function LivePluginCompatibility(): JSX.Element {
  const { t } = useTranslation();
  const [reload, setReload] = useState(0);
  const [state, setState] = useState<LoadState>({ kind: 'loading' });

  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: 'loading' });
    getLivePluginCompatibility(controller.signal).then(
      (report) => {
        if (!controller.signal.aborted) setState({ kind: 'ready', report });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        const message = error instanceof Error && error.message ? error.message : t('实时兼容性查询失败');
        setState({ kind: 'error', message });
      },
    );
    return () => controller.abort();
  }, [reload, t]);

  return (
    <Card className="compat-summary-card" data-testid="live-plugin-compatibility">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0 }}>{t('当前网关实时包兼容性')}</h2>
        <Button size="xs" variant="outline" onClick={() => setReload((n) => n + 1)}>{t('重新检查')}</Button>
      </div>
      <p className="compat-subtitle">
        {t('实时读取已安装账本，按当前网关沙箱策略、制品库与运行器挂载状态逐项校验；下方静态矩阵为历史证据快照。')}
      </p>
      {state.kind === 'loading' && <p role="status" className="form-hint">{t('正在实时检查已安装插件…')}</p>}
      {state.kind === 'error' && (
        <p role="alert" className="plugins-detail-note">{state.message}</p>
      )}
      {state.kind === 'ready' && (
        <>
          <dl className="compat-summary">
            <div><dt>{t('已登记插件')}</dt><dd>{state.report.total}</dd></div>
            <div><dt>{t('包策略兼容')}</dt><dd>{state.report.packageCompatible}</dd></div>
            <div><dt>{t('运行器就绪')}</dt><dd>{state.report.runtimeReady}</dd></div>
            <div><dt>{t('包策略不兼容')}</dt><dd>{state.report.packageIncompatible}</dd></div>
          </dl>
          {state.report.items.length === 0 ? (
            <p className="form-hint">{t('当前没有非卸载状态的插件安装记录。')}</p>
          ) : (
            <ul className="plugins-audit-list" aria-label={t('逐插件实时兼容结果')}>
              {state.report.items.map((item) => (
                <li key={item.plugin_id} className="plugins-audit-item">
                  <div className="plugins-badges" style={{ flexWrap: 'wrap' }}>
                    <code>{item.plugin_id}</code>
                    <span>{item.active_version ? `v${item.active_version}` : '—'}</span>
                    <Badge tone={item.package_compatible ? 'success' : 'danger'}>
                      {item.package_compatible ? t('包兼容') : t('包不兼容')}
                    </Badge>
                    <Badge tone={item.runtime_ready ? 'success' : 'neutral'}>
                      {item.runtime_ready ? t('运行就绪') : `${t('未就绪')}（${item.state}）`}
                    </Badge>
                    {item.issues.length > 0 && (
                      <span className="form-hint">{item.issues.join(' · ')}</span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </Card>
  );
}
