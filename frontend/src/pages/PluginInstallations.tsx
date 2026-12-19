import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { PLUGIN_PAGES } from '../lib/pluginStatus';
import PluginCenter from './PluginCenter';

export default function PluginInstallations(): JSX.Element {
  const { t } = useTranslation();
  return (
    <>
      <header className="page-header">
        <div>
          <h1>{t('插件安装管理')}</h1>
          <p className="form-hint">{t('在这里管理插件来源和安装；账号、模型和路由仍在各自的页面配置。')}</p>
        </div>
        <Link to={PLUGIN_PAGES.overview}>{t('返回插件总览')}</Link>
      </header>
      <PluginCenter autoOpen />
    </>
  );
}
