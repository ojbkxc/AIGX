import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, SkeletonList } from '../../ui';
import { listPluginInstalls, type PluginInstall } from '../../../api/pluginCenter';
import {
  describeLoadFailure,
  failedResource,
  installStateLabel,
  type Resource,
  type WorkspacePanelProps,
} from './types';

export default function NotesPanel({ onOpenPanel }: WorkspacePanelProps): JSX.Element {
  const { t } = useTranslation();
  const [state, setState] = useState<Resource<PluginInstall[]>>({ kind: 'loading' });
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setState({ kind: 'loading' });
    listPluginInstalls(controller.signal).then(
      value => { if (active) setState({ kind: 'ready', value }); },
      error => { if (active) setState(failedResource(error) as Resource<PluginInstall[]>); },
    );
    return () => { active = false; controller.abort(); };
  }, [reload]);

  const installs = state.kind === 'ready' ? state.value.filter(install => install.state !== 'uninstalled') : [];

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2>{t('发布说明')}</h2>
          <p className="form-hint">
            {t('A2A 的更新日志弹窗依赖目录中的 release notes / page 字段；AIGX 的目录契约（CatalogEntry / CatalogRelease）没有发布说明字段，也没有更新日志接口。')}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => setReload(value => value + 1)}>{t('刷新')}</Button>
          <Button variant="outline" size="sm" onClick={() => onOpenPanel('installed')}>{t('已安装插件')}</Button>
        </div>
      </header>

      <div role="status" className="card">
        <div className="card-body space-y-1">
          <strong>{t('更新日志不可用')}</strong>
          <p className="form-hint">
            {t('后端不返回插件发布说明、发布页面链接或 beta 更新日志，因此本面板不能显示更新日志，也不会用版本号拼造说明。')}
          </p>
          <p className="form-hint">
            {t('可替代的真实信息：下方列出安装记录中的版本与来源；兼容性证据见兼容矩阵，校验与升级在安装管理页完成。')}
          </p>
          <p className="form-hint">
            <a href="/plugin-compatibility">{t('查看插件兼容矩阵')}</a>
            {' · '}
            <a href="/plugin-installations">{t('前往安装管理')}</a>
          </p>
        </div>
      </div>

      {state.kind === 'loading' && <SkeletonList rows={3} />}
      {state.kind === 'unavailable' && <p role="status">{t('当前部署未启用插件安装记录接口（503）。')}</p>}
      {state.kind === 'error' && <p role="alert">{describeLoadFailure(state.status, t)}</p>}

      {state.kind === 'ready' && (
        <section className="space-y-2" aria-label={t('已安装版本与来源')}>
          <h2>{t('已安装版本与来源')}</h2>
          {installs.length === 0 ? <p>{t('暂无插件安装记录。')}</p> : (
            <ul className="space-y-2">
              {installs.map(install => (
                <li key={install.plugin_id} className="card">
                  <div className="card-body space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong>{install.plugin_id}</strong>
                      <Badge tone={install.state === 'enabled' ? 'info' : install.state === 'disabled' ? 'warning' : 'neutral'}>
                        {installStateLabel(install, t)}
                      </Badge>
                    </div>
                    <p className="form-hint">
                      {t('活动版本：{{version}}', { version: install.active_version ?? t('无') })}
                    </p>
                    <ul className="space-y-1 text-sm">
                      {Object.values(install.versions).map(record => (
                        <li key={record.version} className="flex flex-wrap items-center gap-2">
                          <code>{record.version}</code>
                          <span className="form-hint">{t('来源 {{source}}', { source: record.source_id })}</span>
                          <Badge tone="neutral">{record.installed ? t('已安装') : t('未安装')}</Badge>
                          {install.active_version === record.version && install.state === 'enabled' && (
                            <Badge tone="info">{t('活动版本')}</Badge>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
