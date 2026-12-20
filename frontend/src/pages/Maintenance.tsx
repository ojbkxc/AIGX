import { useTranslation } from 'react-i18next';
import PluginMaintenanceSnapshots from '../components/plugins/PluginMaintenanceSnapshots';
import MaintenancePanel from '../components/MaintenancePanel';
import PluginPreviewPanel from "../components/PluginPreviewPanel";
import './Maintenance.css';

/**
 * 自动维护（系统设置 → 关于与更新 → 自动维护）。
 * 三个区块：维护任务与执行记录 / 插件目录维护 / 插件文件检查（仅检查，不安装）。
 * 窄屏下由 Maintenance.css 统一收敛边距与溢出；业务口径与边界文案保持原样。
 */
export default function Maintenance(): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="maintenance-page">
      <h2>{t('自动维护')}</h2>
      <p className="form-hint">{t('查看模型目录、软件更新和插件目录的维护设置及执行记录。')}</p>
      <section className="maintenance-section" role="region" aria-label={t('维护任务与执行记录')}>
        <h3 className="maintenance-section-title">{t('维护任务与执行记录')}</h3>
        <MaintenancePanel embedded />
      </section>
      <PluginMaintenanceSnapshots />
      <PluginPreviewPanel />
    </div>
  );
}
