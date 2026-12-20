import { useTranslation } from 'react-i18next';
import { NavLink } from 'react-router-dom';
import { Badge } from '../../ui';
import {
  WORKSPACE_BASE_PATH,
  WORKSPACE_RAILS,
  workspaceRailPath,
} from './nav-model';
import type { WorkspaceRailKey } from './types';

export interface PluginWorkspaceRailProps {
  activeRail: WorkspaceRailKey;
  /** 当前是否处于工作区首页（首页时高亮「工作区首页」）。 */
  homeActive?: boolean;
}

/**
 * A2A 插件页的六类 rail（已安装 / 可更新 / 启动异常 / 提供商 / 定时任务 / 用量采集）。
 * 每类都是真实路由 `/plugin-workspace/:rail`；后端无数据源的类别带「不可用」徽标，
 * 点击后进入对应面板，由面板如实说明原因（不做死链，也不伪造计数）。
 */
export default function PluginWorkspaceRail({
  activeRail,
  homeActive = false,
}: PluginWorkspaceRailProps): JSX.Element {
  const { t } = useTranslation();
  return (
    <nav className="plugin-workspace-rail" aria-label={t('插件分类')}>
      <NavLink
        to={WORKSPACE_BASE_PATH}
        end
        className={({ isActive }) =>
          `plugin-workspace-rail-item${isActive || homeActive ? ' active' : ''}`
        }
        data-testid="workspace-rail-home"
      >
        <span className="plugin-workspace-rail-label">{t('工作区首页')}</span>
        <span className="plugin-workspace-rail-hint">{t('六类 rail 汇总与各管理面板入口。')}</span>
      </NavLink>
      {WORKSPACE_RAILS.map(item => (
        <NavLink
          key={item.key}
          to={workspaceRailPath(item.key)}
          end
          className={({ isActive }) =>
            `plugin-workspace-rail-item${isActive || (!homeActive && activeRail === item.key) ? ' active' : ''}`
          }
          data-testid={`workspace-rail-${item.key}`}
        >
          <span className="plugin-workspace-rail-head">
            <span className="plugin-workspace-rail-label">{t(item.labelKey)}</span>
            {!item.available && (
              <Badge tone="warning" className="plugin-workspace-rail-badge">
                {t('当前不可用')}
              </Badge>
            )}
          </span>
          <span className="plugin-workspace-rail-hint">{t(item.hintKey)}</span>
        </NavLink>
      ))}
    </nav>
  );
}
