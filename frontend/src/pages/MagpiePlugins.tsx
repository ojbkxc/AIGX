import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { MagpieCapabilityInventory } from '../components/MagpieCapabilityInventory';
import MagpieInventory from '../components/plugins/MagpieInventory';
import { Card } from '../components/ui';
import { MAINTENANCE_SETTINGS_PATH } from '../lib/settings-navigation';
import { PLUGIN_PAGES } from '../lib/pluginStatus';

export default function MagpiePlugins(): JSX.Element {
  const { t } = useTranslation();
  return <div className="space-y-4">
    <header className="page-header">
      <div>
        <h1>{t('喜鹊插件管理')}</h1>
        <p>{t('喜鹊的软件包、版本和运行状态独立于 A2A 原生插件。目录收录不代表已经安装或运行。')}</p>
      </div>
      <nav aria-label={t('插件页面导航')} className="flex flex-wrap gap-3">
        <Link to={PLUGIN_PAGES.overview}>{t('返回插件总览')}</Link>
        <Link to={PLUGIN_PAGES.compatibility + '?ecosystem=magpie'}>{t('查看喜鹊插件证据')}</Link>
        <Link to={MAINTENANCE_SETTINGS_PATH}>{t('自动维护')}</Link>
      </nav>
    </header>
    <Card><MagpieInventory /></Card>
    <Card><MagpieCapabilityInventory /></Card>
  </div>;
}
