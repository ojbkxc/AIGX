import { useTranslation } from 'react-i18next';
import { Link, NavLink } from 'react-router-dom';
import { WORKSPACE_EXTERNAL_PAGES, WORKSPACE_PANEL_LINKS } from './nav-model';

/**
 * 工作区子导航：
 *   1. 工作区内部面板（首页 / 插件源 / 文件与离线检查 / 运行与设置 / 发布说明）
 *   2. AIGX 已存在的真实插件页面（总览 / 安装管理 / 定时任务 / 兼容矩阵 / 账号 / 签到 / 路由 / 模型 / 维护）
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
      <div className="plugin-workspace-subnav-group">
        <span className="plugin-workspace-subnav-title">{t('现有插件页面')}</span>
        <div className="plugin-workspace-subnav-links">
          {WORKSPACE_EXTERNAL_PAGES.map(item => (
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
    </div>
  );
}
