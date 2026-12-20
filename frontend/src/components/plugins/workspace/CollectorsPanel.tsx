import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, SkeletonList } from '../../ui';
import { listPluginInstalls, listPluginSources, type PluginInstall, type PluginSource } from '../../../api/pluginCenter';
import {
  collectorEntries,
  describeLoadFailure,
  failedResource,
  installedCollectorVersions,
  type Resource,
  type WorkspacePanelProps,
} from './types';

export default function CollectorsPanel({ onOpenPanel }: WorkspacePanelProps): JSX.Element {
  const { t } = useTranslation();
  const [sources, setSources] = useState<Resource<PluginSource[]>>({ kind: 'loading' });
  const [installs, setInstalls] = useState<Resource<PluginInstall[]>>({ kind: 'loading' });
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setSources({ kind: 'loading' });
    setInstalls({ kind: 'loading' });
    listPluginSources(controller.signal).then(
      value => { if (active) setSources({ kind: 'ready', value }); },
      error => { if (active) setSources(failedResource(error) as Resource<PluginSource[]>); },
    );
    listPluginInstalls(controller.signal).then(
      value => { if (active) setInstalls({ kind: 'ready', value }); },
      error => { if (active) setInstalls(failedResource(error) as Resource<PluginInstall[]>); },
    );
    return () => { active = false; controller.abort(); };
  }, [reload]);

  const entries = sources.kind === 'ready' ? collectorEntries(sources.value) : [];
  const versions = installs.kind === 'ready' ? installedCollectorVersions(installs.value) : [];

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2>{t('用量采集')}</h2>
          <p className="form-hint">
            {t('AIGX 只提供 local_collector 的目录条目与包元数据静态检查；没有本机/服务器采集运行、根目录检测或采集结果接口。')}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => setReload(value => value + 1)}>{t('刷新')}</Button>
          <Button variant="outline" size="sm" onClick={() => onOpenPanel('file-inspect')}>{t('检查采集器包')}</Button>
        </div>
      </header>

      <div role="status" className="card">
        <div className="card-body space-y-1">
          <strong>{t('采集运行不可用')}</strong>
          <p className="form-hint">
            {t('后端没有 /api/local-collectors、/api/client-collectors 或等价的采集运行接口，无法启动采集、检测日志根目录、显示采集用量或最近错误。')}
          </p>
          <p className="form-hint">
            {t('可用能力：通过「文件与离线检查」上传 local_collector ZIP 做布局/权限元数据静态检查（POST /api/plugins/package/inspect）。检查不等于安装或采集。')}
          </p>
        </div>
      </div>

      {(sources.kind === 'loading' || installs.kind === 'loading') && <SkeletonList rows={2} />}
      {sources.kind === 'unavailable' && <p role="status">{t('当前部署未启用插件源接口（503）。')}</p>}
      {sources.kind === 'error' && <p role="alert">{t('插件源：{{message}}', { message: describeLoadFailure(sources.status, t) })}</p>}
      {installs.kind === 'error' && <p role="alert">{t('安装记录：{{message}}', { message: describeLoadFailure(installs.status, t) })}</p>}

      <section className="space-y-2" aria-label={t('采集器目录条目')}>
        <h2>{t('采集器目录条目')}</h2>
        {sources.kind === 'ready' && (entries.length === 0 ? <p>{t('当前插件源目录中没有 local_collector 条目。')}</p> : (
          <ul className="space-y-2">
            {entries.map(entry => (
              <li key={entry.key} className="card">
                <div className="card-body space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong>{entry.name}</strong>
                    <code>{entry.id}</code>
                    <Badge tone="neutral">{entry.origin === 'discovery' ? t('上游发现') : t('目录条目')}</Badge>
                    <Badge tone="neutral">{t('来源 {{source}}', { source: entry.sourceId })}</Badge>
                    {!entry.enabled && <Badge tone="warning">{t('上游已禁用')}</Badge>}
                  </div>
                  <p className="form-hint">
                    {t('声明版本：{{versions}}', { versions: entry.versions.length ? entry.versions.join(', ') : '—' })}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        ))}
      </section>

      <section className="space-y-2" aria-label={t('采集器安装记录')}>
        <h2>{t('采集器安装记录')}</h2>
        {installs.kind === 'ready' && (versions.length === 0 ? <p>{t('没有 local_collector 安装记录。')}</p> : (
          <ul className="space-y-2">
            {versions.map(row => (
              <li key={`${row.pluginId}:${row.version}:${row.sourceId}`} className="card">
                <div className="card-body flex flex-wrap items-center gap-2">
                  <strong>{row.pluginId}</strong>
                  <code>{row.version}</code>
                  <Badge tone="neutral">{t('来源 {{source}}', { source: row.sourceId })}</Badge>
                  <Badge tone={row.active ? 'info' : 'neutral'}>
                    {row.active ? t('已启用（配置）') : row.installed ? t('已安装，配置未启用') : t('已批准，未安装')}
                  </Badge>
                </div>
              </li>
            ))}
          </ul>
        ))}
        <p className="form-hint">
          {t('以上只是安装配置记录，不代表采集器已运行或产生用量。')}{' '}
          <a href="/plugin-installations">{t('前往安装管理')}</a>
        </p>
      </section>
    </div>
  );
}
