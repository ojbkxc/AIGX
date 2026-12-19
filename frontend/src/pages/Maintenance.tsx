import { Link } from 'react-router-dom';
import { PLUGIN_PAGES } from '../lib/pluginStatus';
import { useTranslation } from 'react-i18next';
import MaintenancePanel from '../components/MaintenancePanel';
import PluginPreviewPanel from "../components/PluginPreviewPanel";

/** Task controls and execution history, hosted in administrator settings. */
export default function Maintenance(): JSX.Element {
  const { t } = useTranslation();
  return (
    <>
      <h2>{t('自动维护')}</h2>
      <p className="form-hint">{t('查看模型目录和软件更新的维护设置及执行记录。')}</p>
      <MaintenancePanel embedded />
      <p className="form-hint">
        <Link to={PLUGIN_PAGES.center}>{t('前往安装管理')}</Link>
      </p>
      <PluginPreviewPanel />
    </>
  );
}
