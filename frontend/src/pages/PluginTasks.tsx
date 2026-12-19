import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { listPluginInstalls, type PluginInstall } from '../api/pluginCenter';
import { Button, Card, SkeletonList } from '../components/ui';
import TaskInstanceWorkspace from '../components/plugins/TaskInstanceWorkspace';
import { MAINTENANCE_SETTINGS_PATH } from '../lib/settings-navigation';
import { PLUGIN_PAGES } from '../lib/pluginStatus';

type State = { kind: 'loading' | 'error' | 'unavailable' } | { kind: 'ready'; installs: PluginInstall[] };

export default function PluginTasks(): JSX.Element {
  const { t } = useTranslation();
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: 'loading' });
    listPluginInstalls(controller.signal).then(installs => {
      if (!controller.signal.aborted) setState({ kind: 'ready', installs });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setState({
        kind: error && typeof error === 'object' && 'status' in error && error.status === 503 ? 'unavailable' : 'error',
      });
    });
    return () => controller.abort();
  }, [refresh]);

  const versions = state.kind === 'ready' ? state.installs.flatMap(install =>
    Object.values(install.versions).filter(record => record.category === 'scheduled_task').map(record => ({ install, record }))) : [];

  return <div className="space-y-4">
    <header className="page-header">
      <div>
        <h1>{t('插件定时任务')}</h1>
        <p>{t('定时插件与任务实例分开管理。安装插件不会创建或运行任务。')}</p>
      </div>
      <Link to={PLUGIN_PAGES.overview}>{t('返回插件总览')}</Link>
    </header>
    <Card>
      <section className="space-y-3" aria-labelledby="plugin-task-plugins-title">
        <h2 id="plugin-task-plugins-title">{t('定时任务插件')}</h2>
        <p>{t('只显示安装管理中的定时插件版本记录，不代表运行验收。')}</p>
        <div className="flex flex-wrap gap-2">
          <Link className="btn btn-primary btn-sm" to={PLUGIN_PAGES.scheduledCatalog}>{t('浏览定时插件目录')}</Link>
          <Button size="sm" variant="outline" disabled={state.kind === 'loading'} onClick={() => setRefresh(value => value + 1)}>{t('刷新列表')}</Button>
        </div>
        {state.kind === 'loading' && <SkeletonList rows={2} />}
        {state.kind === 'unavailable' && <p role="status">{t('当前部署未开放定时插件安装记录。')}</p>}
        {state.kind === 'error' && <p role="alert">{t('无法读取定时插件安装记录。')}</p>}
        {state.kind === 'ready' && (versions.length === 0 ? <p>{t('暂无定时插件安装记录。')}</p> :
          <ul className="divide-y">{versions.map(({ install, record }) => <li className="flex flex-wrap gap-2 py-2 break-all" key={JSON.stringify([install.plugin_id, record.version])}>
            <strong>{install.plugin_id}</strong><code>{record.version}</code><span>{t('来源')}：{record.source_id}</span>
            <span>{install.state === 'uninstalled' ? t('已卸载') : !record.installed ? t('已批准，未安装') :
              install.state === 'enabled' && install.active_version === record.version ? t('已安装，配置已启用') : t('已安装，配置未启用')}</span>
          </li>)}</ul>)}
      </section>
    </Card>
    <Card>
      <section className="space-y-3" aria-labelledby="plugin-task-instances-title">
        <h2 id="plugin-task-instances-title">{t('任务实例')}</h2>
        <TaskInstanceWorkspace />
        <p>{t('系统自动维护与上游签到使用各自的管理页。')}</p>
        <div className="flex flex-wrap gap-3">
          <Link to={MAINTENANCE_SETTINGS_PATH}>{t('自动维护')}</Link>
          <Link to={PLUGIN_PAGES.checkins}>{t('上游签到')}</Link>
        </div>
      </section>
    </Card>
  </div>;
}
