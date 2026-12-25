import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import PageHeader from '../components/PageHeader';
import PluginMaintenanceSnapshots from '../components/plugins/PluginMaintenanceSnapshots';
import PluginPreviewPanel from '../components/PluginPreviewPanel';
import MaintenancePage from './maintenance/MaintenancePage';
import './Maintenance.css';

/**
 * 自动维护（A2A v3.7.4 1:1 面板 + AIGX 插件目录维护 / 文件检查）。
 *
 * 主区块「维护任务与执行记录」= MaintenancePage（左右分栏：维护项目清单 + 执行记录，
 * 明细弹窗、维护设置弹窗、计划跟随/冷却/重试均与 A2A 同形）；
 * 下方两个 AIGX 自有区块（插件目录维护快照 / 插件文件检查）保留原样。
 */
export default function Maintenance(): JSX.Element {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [refreshTrigger, setRefreshTrigger] = useState(0);
  const syncSnapshots = (): void => setRefreshTrigger((n) => n + 1);
  return (
    <div className="maintenance-page">
      <PageHeader
        title={t('自动维护')}
        subtitle={t('查看模型目录、软件更新和插件目录的维护设置及执行记录。')}
      />
      <section className="maintenance-section" role="region" aria-label={t('维护任务与执行记录')}>
        <h3 className="maintenance-section-title">{t('维护任务与执行记录')}</h3>
        <MaintenancePage
          t={t}
          onMutated={syncSnapshots}
          onAccount={(accountId) => navigate(`/channels?tab=provider-accounts&account=${encodeURIComponent(accountId)}`)}
        />
      </section>
      <details className="maintenance-advanced" open>
        <summary>{t('高级工具：插件目录快照与离线文件检查')}</summary>
        <div className="maintenance-advanced-body">
          <PluginMaintenanceSnapshots refreshTrigger={refreshTrigger} />
          <PluginPreviewPanel />
        </div>
      </details>
    </div>
  );
}
