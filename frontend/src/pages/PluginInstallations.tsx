import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { PLUGIN_PAGES } from '../lib/pluginStatus';
import PluginCenter from './PluginCenter';

export default function PluginInstallations(): JSX.Element {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const scheduled = params.get('kind') === 'scheduled_task';
  const ecosystem = params.get('ecosystem');
  const initialEcosystem = scheduled ? 'a2a' : ecosystem === 'magpie' || ecosystem === 'a2a' ? ecosystem : 'all';
  return (
    <>
      <header className="page-header">
        <div>
          <h1>{t('插件安装管理')}</h1>
          <p className="form-hint">{t('在这里管理插件来源和安装；账号、模型和路由仍在各自的页面配置。')}</p>
        </div>
        <nav className="flex flex-wrap gap-3" aria-label={t('插件页面导航')}>
          <Link to={PLUGIN_PAGES.overview}>{t('返回插件总览')}</Link>
          {scheduled && <Link to={PLUGIN_PAGES.scheduledTasks}>{t('插件定时任务')}</Link>}
        </nav>
      </header>
      <PluginCenter autoOpen key={String(scheduled)} initialGroup={scheduled ? 'scheduled_task' : 'all'} initialEcosystem={initialEcosystem} />
    </>
  );
}
