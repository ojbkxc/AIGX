import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import PageHeader from '../components/PageHeader';
import PluginWorkspacePanelSlot from '../components/plugins/workspace-shell/PluginWorkspacePanelSlot';
import PluginWorkspaceRail from '../components/plugins/workspace-shell/PluginWorkspaceRail';
import PluginWorkspaceSubnav from '../components/plugins/workspace-shell/PluginWorkspaceSubnav';
import PluginWorkspaceUnavailable from '../components/plugins/workspace-shell/PluginWorkspaceUnavailable';
import {
  activePanelOf,
  activeRailOf,
  resolveWorkspaceRoute,
  WORKSPACE_BASE_PATH,
  workspacePanelPath,
  workspaceRailPath,
} from '../components/plugins/workspace-shell/nav-model';
import { useWorkspacePanelRegistry } from '../components/plugins/workspace-shell/panel-registry';
import type {
  WorkspacePanelId,
  WorkspacePanelRegistry,
  WorkspaceRailKey,
} from '../components/plugins/workspace-shell/types';
import './PluginsWorkspace.css';

export interface PluginsWorkspaceProps {
  /** 仅测试/嵌入使用：直接注入面板注册表，跳过 glob 发现。 */
  panels?: WorkspacePanelRegistry;
}

/**
 * 插件工作区（菜单壳）：A2A 插件菜单的六类 rail + 子导航 + 现有插件页面入口。
 *
 * 路由：
 *   /plugin-workspace                    首页（home 面板）
 *   /plugin-workspace/:rail              六类 rail（installed/updatable/error/providers/scheduled/collectors）
 *   /plugin-workspace/sources            插件源面板
 *   /plugin-workspace/file-inspect       文件与离线检查面板
 *   /plugin-workspace/settings           运行与设置面板
 *   /plugin-workspace/notes              发布说明面板
 *
 * 本壳只做导航与布局；面板内容由 plugin-menu-panels 的注册表提供。
 * 后端缺失的能力统一在「当前不支持的能力」里明示原因，不做死链或假操作。
 */
export default function PluginsWorkspace({ panels }: PluginsWorkspaceProps): JSX.Element {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const params = useParams<{ rail?: string }>();
  const resolved = resolveWorkspaceRoute(params.rail);
  const registry = useWorkspacePanelRegistry(panels);

  const onRailChange = useCallback(
    (next: WorkspaceRailKey) => navigate(workspaceRailPath(next)),
    [navigate],
  );
  const onOpenPanel = useCallback(
    (id: WorkspacePanelId) => navigate(workspacePanelPath(id)),
    [navigate],
  );

  if (resolved.kind === 'unknown') {
    return <Navigate to={WORKSPACE_BASE_PATH} replace />;
  }

  const activeRail = activeRailOf(resolved);
  const activePanel = activePanelOf(resolved);
  const homeActive = resolved.kind === 'home';

  return (
    <div className="plugin-workspace" data-testid="plugins-workspace-page">
      <PageHeader
        title={t('插件工作区')}
        subtitle={t('统一入口：按 A2A 插件菜单的六类视图组织；后端未提供的能力会明确标注不可用，不伪造数据或操作。')}
        actions={
          <nav className="plugin-workspace-header-links" aria-label={t('插件页面导航')}>
            <Link to="/plugin-center" className="btn btn-outline btn-sm">
              {t('返回插件总览')}
            </Link>
            <Link to="/plugin-installations" className="btn btn-primary btn-sm">
              {t('前往插件安装管理')}
            </Link>
          </nav>
        }
      />

      <div className="plugin-workspace-layout">
        <aside className="plugin-workspace-aside">
          <PluginWorkspaceRail activeRail={activeRail} homeActive={homeActive} />
          <PluginWorkspaceUnavailable />
        </aside>

        <div className="plugin-workspace-main">
          <PluginWorkspaceSubnav />
          <section
            className="plugin-workspace-content"
            aria-label={t('插件工作区内容')}
            data-active-rail={activeRail}
            data-active-panel={activePanel}
          >
            <PluginWorkspacePanelSlot
              panel={activePanel}
              rail={activeRail}
              onRailChange={onRailChange}
              onOpenPanel={onOpenPanel}
              registry={registry}
            />
          </section>
        </div>
      </div>
    </div>
  );
}
