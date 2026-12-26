/**
 * 全局插件宿主诊断弹窗（对齐 A2A PluginDiagnostics + AIGX 审计与子页面入口）。
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Badge, Button, Modal } from '../../components/ui';
import { listPluginAudit, type PluginAuditEvent } from '../../api/pluginCenter';
import { getPluginDiagnostics, type PluginDiagnostics } from '../../api/pluginExtras';
import { useScriptRuntime } from '../../components/plugins/useMagpieCatalog';

export function PluginDiagnosticsDialog({
  open,
  onClose,
  onConfigureBun,
}: {
  open: boolean;
  onClose: () => void;
  onConfigureBun?: () => void;
}): JSX.Element | null {
  const { t, i18n } = useTranslation();
  const [diag, setDiag] = useState<PluginDiagnostics | null>(null);
  const [diagError, setDiagError] = useState(false);
  const [scriptRuntime] = useScriptRuntime(open);
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditEvents, setAuditEvents] = useState<PluginAuditEvent[] | null>(null);
  const [auditError, setAuditError] = useState(false);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    let active = true;
    setDiagError(false);
    getPluginDiagnostics(controller.signal).then(
      (res) => { if (active) setDiag(res); },
      () => { if (active) setDiagError(true); },
    );
    return () => { active = false; controller.abort(); };
  }, [open]);

  if (!open) return null;

  const toggleAudit = () => {
    const next = !auditOpen;
    setAuditOpen(next);
    if (!next || auditEvents !== null || auditLoading) return;
    setAuditLoading(true);
    setAuditError(false);
    listPluginAudit(new AbortController().signal).then(
      (events) => setAuditEvents(events),
      () => setAuditError(true),
    ).finally(() => setAuditLoading(false));
  };

  return (
    <Modal open onClose={onClose} title={t('诊断信息')} size="md">
      <div className="plugins-more" data-testid="plugin-diagnostics-dialog">
        {diagError ? (
          <p className="plugins-detail-note" role="alert">{t('未能读取宿主诊断信息。')}</p>
        ) : diag ? (
          <dl className="plugins-detail-grid">
            <div><dt>{t('插件目录')}</dt><dd><code className="plugins-wrap-code">{diag.pluginsDir || '—'}</code></dd></div>
            <div><dt>{t('当前平台')}</dt><dd><code>{diag.target || '—'}</code></dd></div>
            <div><dt>{t('协议版本')}</dt><dd>{diag.protocol || '—'}</dd></div>
            <div>
              <dt>{t('运行器状态')}</dt>
              <dd>
                <Badge tone={diag.host.ready && (diag.host.failedRunners ?? 0) === 0 ? 'success' : 'warning'}>
                  {diag.host.activeRunners} / {diag.host.runnerCount}
                </Badge>
                {(diag.host.failedRunners ?? 0) > 0 && (
                  <span className="form-hint"> · {t('失败 {{count}}', { count: diag.host.failedRunners })}</span>
                )}
              </dd>
            </div>
          </dl>
        ) : (
          <p className="form-hint" role="status">{t('加载中…')}</p>
        )}

        {diag?.host.lastError && (
          <p className="plugins-detail-note" role="alert">{diag.host.lastError}</p>
        )}

        <div className="plugins-more-item">
          <div>
            <strong>{t('脚本宿主运行环境')}</strong>
            <p className="form-hint">
              {scriptRuntime.kind === 'loading' && t('正在读取脚本宿主状态…')}
              {scriptRuntime.kind === 'unavailable' && t('当前部署未启用脚本宿主状态接口（503），无法确认脚本运行时。')}
              {scriptRuntime.kind === 'error' && t('脚本宿主状态读取失败。')}
              {scriptRuntime.kind === 'ready' && (scriptRuntime.status.supported
                ? t('脚本宿主可用，运行时为 {{host}}。', { host: scriptRuntime.status.host })
                : t('AIGX 不内置 Bun 脚本宿主（原因：{{reason}}）。Magpie / OpenCode / Pi 等脚本 provider 只能浏览目录，无法安装、启用或运行；Bun 路径、系统检测与软件托管设置均不可用。', {
                  reason: scriptRuntime.status.reason || t('未提供'),
                }))}
            </p>
          </div>
          {onConfigureBun && scriptRuntime.kind === 'ready' && scriptRuntime.status.supported && (
            <Button variant="outline" size="sm" onClick={() => { onClose(); onConfigureBun(); }}>
              {t('配置 Bun')}
            </Button>
          )}
        </div>

        <div className="plugins-more-item">
          <div>
            <strong>{t('安装审计日志')}</strong>
            <p className="form-hint">{t('查看近期插件源变更、包校验、批准与启停记录。')}</p>
          </div>
          <Button variant="outline" size="sm" onClick={toggleAudit}>
            {auditOpen ? t('收起') : t('查看审计')}
          </Button>
        </div>

        {auditOpen && (
          <div className="plugins-verify-box" role="region" aria-label={t('安装审计日志')}>
            {auditLoading && <p role="status" className="form-hint">{t('加载中…')}</p>}
            {auditError && <p role="alert" className="plugins-detail-note">{t('审计日志读取失败。')}</p>}
            {auditEvents && (auditEvents.length === 0 ? (
              <p className="form-hint">{t('暂无审计记录。')}</p>
            ) : (
              <ul className="plugins-audit-list">
                {auditEvents.slice(0, 20).map((evt) => (
                  <li key={evt.seq} className="plugins-audit-item">
                    <div className="plugins-badges">
                      <Badge tone="neutral">{evt.action}</Badge>
                      {evt.plugin_id && <code>{evt.plugin_id}{evt.version ? `@${evt.version}` : ''}</code>}
                      {evt.revision != null && <span className="form-hint">r{evt.revision}</span>}
                    </div>
                    <span className="form-hint">
                      {evt.actor_id} · {new Date(evt.at_utc_ms).toLocaleString(i18n?.language)}
                    </span>
                  </li>
                ))}
              </ul>
            ))}
          </div>
        )}

        <div className="plugins-more-item">
          <div>
            <strong>{t('插件源与安装管理')}</strong>
            <p className="form-hint">{t('管理自定义插件源、校验安装包、批准并启用在安装管理页。')}</p>
          </div>
          <Link className="btn btn-outline btn-sm" to="/plugin-installations">{t('前往')}</Link>
        </div>
        <div className="plugins-more-item">
          <div>
            <strong>{t('插件总览')}</strong>
            <p className="form-hint">{t('查看所有插件模块与后端端点接入状态。')}</p>
          </div>
          <Link className="btn btn-outline btn-sm" to="/plugin-center">{t('前往')}</Link>
        </div>
        <div className="plugins-more-item">
          <div>
            <strong>{t('兼容矩阵')}</strong>
            <p className="form-hint">{t('查看原包版本、验证结果与当前阻塞原因。')}</p>
          </div>
          <Link className="btn btn-outline btn-sm" to="/plugin-compatibility">{t('前往')}</Link>
        </div>
        <div className="plugins-more-item">
          <div>
            <strong>{t('A2A 插件系统')}</strong>
            <p className="form-hint">{t('查看生命周期、账号、模型、签到与路由实时状态。')}</p>
          </div>
          <Link className="btn btn-outline btn-sm" to="/plugin-system">{t('前往')}</Link>
        </div>
      </div>
    </Modal>
  );
}
