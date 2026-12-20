import { Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { SkeletonList } from '../../ui';
import { WORKSPACE_PANEL_LINKS } from './nav-model';
import type { WorkspacePanelRegistryState } from './panel-registry';
import type { WorkspacePanelId, WorkspacePanelProps } from './types';

export interface PluginWorkspacePanelSlotProps extends WorkspacePanelProps {
  panel: WorkspacePanelId;
  registry: WorkspacePanelRegistryState;
}

/**
 * 面板槽位：优先渲染 plugin-menu-panels 注册的真实面板；
 * 面板模块尚未集成时渲染诚实回退（说明 + 现有真实页面入口），不伪造面板内容。
 */
export default function PluginWorkspacePanelSlot({
  panel,
  rail,
  onRailChange,
  onOpenPanel,
  registry,
}: PluginWorkspacePanelSlotProps): JSX.Element {
  const { t } = useTranslation();
  const Panel = registry.panels[panel];

  if (Panel) {
    return (
      <Suspense fallback={<SkeletonList rows={5} />}>
        <Panel rail={rail} onRailChange={onRailChange} onOpenPanel={onOpenPanel} />
      </Suspense>
    );
  }

  if (!registry.loaded) {
    return (
      <div className="plugin-workspace-panel-loading">
        <SkeletonList rows={5} />
      </div>
    );
  }

  const meta = WORKSPACE_PANEL_LINKS.find(item => item.id === panel);
  return (
    <div className="plugin-workspace-panel-fallback" data-testid={`workspace-panel-fallback-${panel}`}>
      <h2>{t('该面板尚未接入')}</h2>
      <p>
        {meta
          ? t('当前构建未包含「{{name}}」功能面板。可先前往现有插件页面：', { name: t(meta.labelKey) })
          : t('当前构建未包含该功能面板。可先前往现有插件页面：')}
      </p>
      <div className="plugin-workspace-panel-fallback-links">
        <Link to="/plugin-installations" className="btn btn-outline btn-sm">
          {t('前往插件安装管理')}
        </Link>
        <Link to="/plugin-center" className="btn btn-outline btn-sm">
          {t('返回插件总览')}
        </Link>
        <Link to="/plugin-tasks" className="btn btn-outline btn-sm">
          {t('插件定时任务')}
        </Link>
      </div>
    </div>
  );
}
