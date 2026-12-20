import { useTranslation } from 'react-i18next';
import { Link, NavLink } from 'react-router-dom';
import {
  WORKSPACE_EXTERNAL_GROUP_LABELS,
  WORKSPACE_EXTERNAL_PAGES,
  WORKSPACE_PANEL_LINKS,
  type WorkspaceExternalPageGroup,
} from './nav-model';

const EXTERNAL_GROUPS: readonly WorkspaceExternalPageGroup[] = ['pages', 'related'];

/**
 * 工作区子导航（三组，减少重复入口与视觉噪音）：
 *   1. 工作区面板：首页 / 插件源 / 文件与离线检查 / 运行与设置 / 发布说明
 *   2. 插件页面：总览 / 安装管理 / 定时任务 / 兼容矩阵（核心四页）
 *   3. 关联配置：插件账号 / 预登记与模型审核 / 签到 / 路由 / 模型管理 / 目录维护
 * 全部是真实可达路由；不存在的入口不放在这里（见 PluginWorkspaceUnavailable）。
 */
export default function PluginWorkspaceSubnav(): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="plugin-workspace-subnav" role="navigation" aria-label={t('插件工作区导航')}>
      <div className="plugin-workspace-subnav-group">
        <span className="plugin-workspace-subnav-title">{t('工作区面板')}</span>
        <div className="plugin-workspace-subnav-links">
          {WORKSPACE_PANEL_LINKS.map(item => (
            <NavLink
              key={item.id}
              to={item.path}
              end
              title={t(item.hintKey)}
              className={({ isActive }) =>
                `plugin-workspace-subnav-link${isActive ? ' active' : ''}`
              }
              data-testid={`workspace-panel-link-${item.id}`}
            >
              {t(item.labelKey)}
            </NavLink>
          ))}
        </div>
      </div>
      {EXTERNAL_GROUPS.map(group => {
        const items = WORKSPACE_EXTERNAL_PAGES.filter(item => item.group === group);
        return (
          <div key={group} className="plugin-workspace-subnav-group">
            <span className="plugin-workspace-subnav-title">
              {t(WORKSPACE_EXTERNAL_GROUP_LABELS[group])}
            </span>
            <div className="plugin-workspace-subnav-links">
              {items.map(item => (
                <Link
                  key={item.path}
                  to={item.path}
                  title={t(item.hintKey)}
                  className="plugin-workspace-subnav-link"
                  data-testid={`workspace-page-link-${item.path}`}
                >
                  {t(item.labelKey)}
                </Link>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
