/**
 * 插件工作台统一子 tab 壳（用户 IA 要求，2026-12-21）。
 *
 * 「插件工作台」的六个子 tab 页（顺序固定）：
 *   插件 → 账号 → 签到中心 → 路由 → 定时任务 → 自动维护
 *
 * 这六个页面共用同一排 tab：从任意一个 tab 页都能看到同一排子 tab 并直接互跳，
 * 当前路由对应项高亮（aria-current="page"）。
 *
 * 用法（App.tsx）：
 *   <PluginWorkspaceLayout><PluginsPage /></PluginWorkspaceLayout>
 *   /channels 仅在 `?tab=provider-accounts` 时套本壳（其它 tab 是供应渠道页自身）。
 *
 * 路由口径：
 *   plugins      /plugins
 *   accounts     /channels?tab=provider-accounts
 *   checkin      /channels/checkins
 *   routing      /routing
 *   scheduled    /scheduled-tasks
 *   maintenance  /maintenance
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router-dom';
import './PluginWorkspaceTabs.css';

export type PluginWorkspaceTabKey =
  | 'plugins'
  | 'accounts'
  | 'checkin'
  | 'routing'
  | 'scheduled'
  | 'maintenance';

export interface PluginWorkspaceTabDef {
  key: PluginWorkspaceTabKey;
  /** 中文原文 i18n key（侧栏同名菜单复用同一 key）。 */
  labelKey: string;
  to: string;
}

export const PLUGIN_WORKSPACE_TABS: readonly PluginWorkspaceTabDef[] = [
  { key: 'plugins', labelKey: '插件', to: '/plugins' },
  { key: 'accounts', labelKey: '账号', to: '/channels?tab=provider-accounts' },
  { key: 'checkin', labelKey: '签到中心', to: '/channels/checkins' },
  { key: 'routing', labelKey: '路由', to: '/routing' },
  { key: 'scheduled', labelKey: '定时任务', to: '/scheduled-tasks' },
  { key: 'maintenance', labelKey: '自动维护', to: '/maintenance' },
];

/**
 * 当前路由命中的 tab key；不在六个页里返回 null。
 * 纯函数（便于单测）：账号 tab 仅在 /channels?tab=provider-accounts 时命中。
 */
export function activePluginWorkspaceTab(pathname: string, search: string): PluginWorkspaceTabKey | null {
  if (
    pathname === '/plugins' || pathname.startsWith('/plugins/')
    || pathname === '/plugin-installations' || pathname.startsWith('/plugin-installations/')
    || pathname === '/plugin-center' || pathname.startsWith('/plugin-center/')
    || pathname === '/plugin-compatibility' || pathname.startsWith('/plugin-compatibility/')
    || pathname === '/plugin-system' || pathname.startsWith('/plugin-system/')
  ) return 'plugins';
  if (pathname === '/channels') {
    const tab = new URLSearchParams(search).get('tab');
    return tab === 'provider-accounts' ? 'accounts' : null;
  }
  if (pathname === '/channels/checkins' || pathname.startsWith('/channels/checkins/')) return 'checkin';
  if (pathname === '/routing' || pathname.startsWith('/routing/')) return 'routing';
  if (
    pathname === '/scheduled-tasks' || pathname.startsWith('/scheduled-tasks/')
    || pathname === '/plugin-tasks' || pathname.startsWith('/plugin-tasks/')
  ) return 'scheduled';
  if (pathname === '/maintenance' || pathname.startsWith('/maintenance/')) return 'maintenance';
  return null;
}

export interface PluginWorkspaceTabsProps {
  className?: string;
}

/** 六子 tab 栏（路由链接，当前项高亮）。 */
export function PluginWorkspaceTabs({ className }: PluginWorkspaceTabsProps): JSX.Element {
  const { t } = useTranslation();
  const location = useLocation();
  const active = activePluginWorkspaceTab(location.pathname, location.search);
  return (
    <nav
      className={`plugin-workspace-tabs${className ? ` ${className}` : ''}`}
      aria-label={t('插件工作台')}
      data-testid="plugin-workspace-tabs"
    >
      {PLUGIN_WORKSPACE_TABS.map((tab) => (
        <Link
          key={tab.key}
          to={tab.to}
          className="plugin-workspace-tab"
          aria-current={active === tab.key ? 'page' : undefined}
          data-tab={tab.key}
        >
          {t(tab.labelKey)}
        </Link>
      ))}
    </nav>
  );
}

export interface PluginWorkspaceLayoutProps {
  children: ReactNode;
}

/** 六页共用壳：顶部子 tab 栏 + 页面内容。 */
export function PluginWorkspaceLayout({ children }: PluginWorkspaceLayoutProps): JSX.Element {
  return (
    <div className="plugin-workspace-shell" data-testid="plugin-workspace-shell">
      <PluginWorkspaceTabs />
      <div className="plugin-workspace-body">{children}</div>
    </div>
  );
}

export default PluginWorkspaceTabs;
