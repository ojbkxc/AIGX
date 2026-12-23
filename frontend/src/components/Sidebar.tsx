import React from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { clearSession } from '../api/auth-session';
import { saveLastSignIn } from '../lib/last-sign-in';
import { getString } from '../lib/storage';
import { STORAGE_KEYS } from '../lib/storage-keys';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { getLanguageCycle, setLanguage } from '../i18n';
import { cycleTheme, useThemeMode } from '../lib/theme';
import { useBranding } from '../hooks/useBranding';
import type { BrandingData } from '../types';
import { endpoints as usersModelsApi } from '../api/endpoints/users_models';
import { isAdmin } from '../lib/utils';
import {
  ChevronDown, Menu,
  PanelLeftClose, PanelLeftOpen, Sun, Moon, Monitor, Languages, LogOut,
  RotateCcw, Search, UserRound, MoreHorizontal,
} from 'lucide-react';
import MobileDrawer from './ui/MobileDrawer';
import MobilePrimaryNav from './MobilePrimaryNav';
import SidebarCheckin from './SidebarCheckin';
import GlobalSearchEntry from './GlobalSearchEntry';
import { PLUGIN_WORKSPACE_TABS, activePluginWorkspaceTab } from './PluginWorkspaceTabs';
import { useSidebarLayout } from '../hooks/useSidebarLayout';
import {
  SIDEBAR_GROUPS,
  SIDEBAR_MENUS,
  cloneLayout,
  menuOf,
  roleFilter,
  type SidebarLayout,
  type SidebarMenu,
} from '../lib/sidebar-layout';
import { mobileMenuOrder } from '../lib/mobile-menu';
import './Sidebar.css';

const SEARCH_ITEMS = [
  ...SIDEBAR_MENUS.map(({ key, labelKey, adminOnly, hideForAdmin }) => ({
    path: key, labelKey, adminOnly, hideForAdmin,
  })),
  ...PLUGIN_WORKSPACE_TABS
    .filter((tab) => tab.key !== 'plugins')
    .map((tab) => ({
      path: tab.to,
      labelKey: tab.labelKey,
      adminOnly: true,
      hideForAdmin: false,
    })),
];

/** 恢复所有隐藏：清空逐项隐藏列表。 */
function restoreHidden(layout: SidebarLayout): SidebarLayout {
  const next = cloneLayout(layout);
  next.hidden = [];
  return next;
}

interface SidebarContentProps {
  brand: BrandingData;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  /** 移动端抽屉形态：隐藏收缩按钮（抽屉本身即开合） */
  isDrawer: boolean;
  layout: SidebarLayout;
  onApply: (next: SidebarLayout | null) => boolean;
  /** 打开全局搜索（Ctrl/⌘+K）：侧栏常驻入口，提升可发现性 */
  onOpenSearch: () => void;
  onNavigate?: () => void;
}

/** 侧栏内容（桌面常驻 / 移动抽屉共用） */
function SidebarContent({ brand, collapsed, onToggleCollapsed, isDrawer, layout, onApply, onOpenSearch, onNavigate }: SidebarContentProps): JSX.Element {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { t, i18n } = useTranslation();
  const [userMenuOpen, setUserMenuOpen] = React.useState<boolean>(false);
  const [moreOpen, setMoreOpen] = React.useState(false);
  const moreId = React.useId();
  const accountMenuId = React.useId();

  const accountRef = React.useRef<HTMLButtonElement>(null);
  const navRef = React.useRef<HTMLElement>(null);
  const location = useLocation();
  const mode = useThemeMode();
  const ThemeIcon = { light: Sun, dark: Moon, system: Monitor }[mode];

  React.useEffect(() => {
    navRef.current?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [location.pathname, location.search, collapsed, layout]);

  // 点击外部关闭用户菜单
  React.useEffect(() => {
    if (!userMenuOpen) return;
    const onDoc = (): void => setUserMenuOpen(false);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setUserMenuOpen(false);
        accountRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('click', onDoc);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('click', onDoc);
    };
  }, [userMenuOpen]);

  const loggingOut = React.useRef(false);
  const handleLogout = (): void => {
    if (loggingOut.current) return;
    loggingOut.current = true;
    setUserMenuOpen(false);
    // Keep the browser-local sign-in hint, never the authenticated session.
    saveLastSignIn(getString(STORAGE_KEYS.AUTH.EMAIL));
    // request() captures the old authorization header synchronously. Exiting
    // the local session doesn't have to wait for the server response.
    void usersModelsApi.logout().catch(() => undefined);
    clearSession();
    queryClient.clear();
    navigate('/login', { replace: true });
  };

  const toggleTheme = (): void => {
    void cycleTheme();
  };

  const { current: currentLanguage, next: nextLanguage } = getLanguageCycle(
    i18n.resolvedLanguage ?? i18n.language,
  );
  const languageAction = `${t('切换语言')}: ${nextLanguage.label}`;

  const email = localStorage.getItem('email') || 'Admin';
  const username = localStorage.getItem('username') || '';

  // 角色过滤（唯一口径在 lib/sidebar-layout.roleFilter）：
  // 管理员不见 hideForAdmin（如「我的订单」），普通用户不见 adminOnly。
  const adminUser = isAdmin();

  // 「已隐藏 N 项」只数当前角色真能看见的项：管理员隐藏了「管理」组里的项后
  // 切到普通账号，提示条不该冒出个点不动的计数。
  const hiddenCount = layout.hidden.filter((key) => {
    const menu = menuOf(key);
    return Boolean(menu) && roleFilter([menu as SidebarMenu], adminUser).length > 0;
  }).length;

  // 分组渲染：顺序按 SIDEBAR_GROUPS，组内按 SIDEBAR_MENUS 顺序；
  // 跳过 hidden 与角色不可见项；空组不渲染（普通用户看不到管理组时不留空分隔）。
  const visible = roleFilter(SIDEBAR_MENUS, adminUser).filter((m) => !layout.hidden.includes(m.key));
  const isPluginWorkspaceRoute = activePluginWorkspaceTab(location.pathname, location.search) !== null;
  const activeRouteKey = location.pathname === '/tools'
    ? '/agent'
    : isPluginWorkspaceRoute
      ? '/plugins'
      : location.pathname;
  const { primary, more } = isDrawer
    ? mobileMenuOrder(visible, adminUser, activeRouteKey)
    : { primary: [], more: visible };
  const groups = SIDEBAR_GROUPS
    .map((g) => ({ ...g, items: more.filter((m) => m.group === g.id) }))
    .filter((g) => g.items.length > 0);

  const renderLink = (item: SidebarMenu) => {
    const label = t(item.labelKey);
    const onClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
      if (!event.defaultPrevented && event.button === 0
        && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
        onNavigate?.();
      }
    };
    const contents = <><item.icon size={17} strokeWidth={1.8} /><span>{label}</span></>;
    if (item.key === '/channels' && isPluginWorkspaceRoute) {
      return (
        <Link key={item.key} to={item.key} className="nav-item"
          aria-label={label} title={label} onClick={onClick}>{contents}</Link>
      );
    }
    if ((item.key === '/agent' && location.pathname === '/tools') || (item.key === '/plugins' && isPluginWorkspaceRoute)) {
      return (
        <Link key={item.key} to={item.key} className="nav-item active" aria-current="page"
          aria-label={label} title={label} onClick={onClick}>{contents}</Link>
      );
    }
    return (
      <NavLink key={item.key} to={item.key} end={item.end}
        className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}
        aria-label={label} title={label} onClick={onClick}>{contents}</NavLink>
    );
  };

  return (
    <aside
      className={`sidebar-aside ${collapsed ? 'sidebar-aside-collapsed' : ''} ${isDrawer ? 'sidebar-aside-drawer' : ''}`}
    >
      <div className="sidebar-head">
        {!collapsed && (
          <>
            <img src={brand.logo_url} alt="" width={32} height={32} />
            <div className="sidebar-head-text">
              <div className="sidebar-title" title={brand.panel_name}>{brand.panel_name}</div>
            </div>
          </>
        )}
        {!isDrawer && (
          <button
            type="button"
            className="sidebar-collapse-btn"
            onClick={onToggleCollapsed}
            title={collapsed ? t('展开侧边栏') : t('收起侧边栏')}
            aria-label={collapsed ? t('展开侧边栏') : t('收起侧边栏')}
            aria-expanded={!collapsed}
          >
            {collapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
          </button>
        )}
      </div>

      {/* 全局搜索常驻入口：Ctrl/⌘+K 此前只有快捷键、无界面入口，可发现性差 */}
      <button
        type="button"
        className="sidebar-search-btn"
        onClick={onOpenSearch}
        aria-label={t('搜索页面与配置项')}
        title={t('搜索页面与配置项（{{shortcut}}）', { shortcut: navigator.platform?.includes('Mac') ? '⌘K' : 'Ctrl+K' })}
      >
        <Search size={15} strokeWidth={1.8} />
        {!collapsed && (
          <>
            <span className="sidebar-search-label">{t('搜索')}</span>
            <kbd className="sidebar-search-kbd">{navigator.platform?.includes('Mac') ? '⌘K' : 'Ctrl K'}</kbd>
          </>
        )}
      </button>
      <nav className="sidebar-nav" ref={navRef} aria-label={t('导航菜单')}>
        {isDrawer && <div className="sidebar-main-links">{primary.map(renderLink)}</div>}
        {isDrawer && more.length > 0 && (
          <button
            type="button"
            className="sidebar-search-btn sidebar-more-btn"
            aria-expanded={moreOpen}
            aria-controls={moreId}
            onClick={() => setMoreOpen((open) => !open)}
          >
            <MoreHorizontal size={16} aria-hidden="true" />
            <span className="sidebar-search-label">{t('更多')}</span>
            <ChevronDown size={14} aria-hidden="true" />
          </button>
        )}
        <div className="sidebar-extra-links" id={isDrawer ? moreId : undefined} hidden={isDrawer && !moreOpen}>
          {groups.map((group) => (
            <div key={group.id} className="sidebar-nav-group" role="group" aria-label={t(group.labelKey)}>
              {group.items.map(renderLink)}
            </div>
          ))}
        </div>
        {/* 恢复入口：隐藏单项后必须给一条回来的路 */}
        {hiddenCount > 0 && (
          <button type="button" className="sidebar-restore-groups" onClick={() => onApply(restoreHidden(layout))}>
            <RotateCcw size={12} strokeWidth={1.8} />
            <span>{t('已隐藏 {{n}} 项 · 恢复', { n: hiddenCount })}</span>
          </button>
        )}
      </nav>

      {/* Footer：用户区（收缩态仅头像）+ 收进菜单的主题/语言/退出 */}
      <div className="sidebar-footer">
        <div className="sidebar-user">
          <button
            type="button"
            ref={accountRef}
            aria-expanded={userMenuOpen}
            aria-controls={accountMenuId}
            aria-label={t('账户菜单')}
            className="sidebar-user-btn"
            title={t('账户菜单')}
            onClick={(e) => { e.stopPropagation(); setUserMenuOpen((v) => !v); }}
          >
            <span className="sidebar-avatar">{email.charAt(0).toUpperCase()}</span>
            {!collapsed && (
              <>
                <span className="sidebar-user-info">
                  <span className="sidebar-user-email">{email}</span>
                  {username && <span className="sidebar-user-name">{username}</span>}
                </span>
                <ChevronDown size={13} className="sidebar-user-chevron" />
              </>
            )}
          </button>
          <div className="sidebar-user-menu" id={accountMenuId} hidden={!userMenuOpen} onClick={(e) => e.stopPropagation()}>
            <SidebarCheckin open={userMenuOpen} onNavigate={() => { setUserMenuOpen(false); onNavigate?.(); }} />
            <button type="button" onClick={() => {
              setUserMenuOpen(false);
              onNavigate?.();
              navigate('/profile');
            }}>
              <UserRound size={15} aria-hidden="true" />
              <span>{t('个人中心')}</span>
            </button>
            <button type="button" onClick={() => { setUserMenuOpen(false); toggleTheme(); }}>
              <ThemeIcon size={15} />
              <span>{t('切换主题')}</span>
            </button>
            <button type="button"
              aria-label={`${currentLanguage.label}. ${languageAction}`}
              title={languageAction}
              onClick={() => void setLanguage(nextLanguage.code)}>
              <Languages size={15} aria-hidden="true" />
              <span lang={currentLanguage.code === 'zh' ? 'zh-CN' : 'en'}>
                {currentLanguage.label}
              </span>
            </button>
            <button type="button" className="sidebar-user-menu-danger" onClick={handleLogout}>
              <LogOut size={13} />
              <span>{t('退出登录')}</span>
            </button>
          </div>
        </div>
      </div>

    </aside>
  );
}

export default function Sidebar(): JSX.Element {
  const location = useLocation();
  const { t } = useTranslation();
  const brand = useBranding();
  const admin = isAdmin();
  const activeWorkspaceTabKey = activePluginWorkspaceTab(location.pathname, location.search);
  const activeWorkspaceTab = activeWorkspaceTabKey
    ? PLUGIN_WORKSPACE_TABS.find((tab) => tab.key === activeWorkspaceTabKey) ?? null
    : null;
  const activeRouteKey = location.pathname === '/tools'
    ? '/agent'
    : activeWorkspaceTab !== null
      ? '/plugins'
      : location.pathname;
  const activeItem = roleFilter(SIDEBAR_MENUS, admin).find(({ key, end }) =>
    activeRouteKey === key || (!end && activeRouteKey.startsWith(`${key}/`)),
  );
  // 移动端抽屉开关：仅 ≤767px 由汉堡按钮触发
  const [mobileOpen, setMobileOpen] = React.useState<boolean>(false);
  // Ctrl/Cmd+K 全局搜索面板
  const [searchOpen, setSearchOpen] = React.useState<boolean>(false);
  const closeMobile = React.useCallback(() => setMobileOpen(false), []);
  const closeSearch = React.useCallback(() => setSearchOpen(false), []);
  // 侧边栏展开/收缩：唯一开关，收缩后为窄图标栏
  const [collapsed, setCollapsed] = React.useState<boolean>(() => {
    try {
      return localStorage.getItem('sidebar_collapsed_global') === 'true';
    } catch {
      return false;
    }
  });
  // 布局状态提到这里（而不是各 SidebarContent 自己 useState）：
  // 桌面栏与移动抽屉是同一个组件的两个实例，状态留在实例里就会出现
  // 「抽屉里改了、桌面栏还显示」。
  const { layout, apply } = useSidebarLayout();

  // 切换展开/收缩并持久化（全局布局联动 .main-content 边距）
  const toggleCollapsed = (): void => {
    setCollapsed((prev) => {
      const next = !prev;
      try { localStorage.setItem('sidebar_collapsed_global', next ? 'true' : 'false'); } catch { /* 忽略持久化失败 */ }
      return next;
    });
  };

  // 同步 data 属性（刷新后保持收缩态；随 collapsed 变化保持全局布局一致）
  React.useEffect(() => {
    document.documentElement.dataset.sidebarCollapsed = collapsed ? 'true' : 'false';
  }, [collapsed]);

  // 路由切换后自动收起移动端抽屉
  React.useEffect(() => {
    setMobileOpen(false);
  }, [location.pathname, location.search]);

  // Ctrl/Cmd+K 唤起全局搜索
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.repeat || e.altKey || e.shiftKey) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setMobileOpen(false);
        setSearchOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <>
      <header className="mobile-topbar">
        <button type="button" className="mobile-menu-btn" onClick={() => setMobileOpen(true)}
          aria-expanded={mobileOpen} aria-label={t('打开菜单')}>
          <Menu size={20} />
        </button>
        <div className="mobile-brand">
          <img src={brand.logo_url} alt="" width={26} height={26} />
          <span>
            {activeWorkspaceTab
              ? t(activeWorkspaceTab.labelKey)
              : activeItem && activeItem.key !== '/'
                ? t(activeItem.labelKey)
                : brand.panel_name}
          </span>
        </div>
        <button type="button" onClick={() => setSearchOpen(true)} aria-label={t('搜索页面与配置项')}>
          <Search size={19} />
        </button>
      </header>
      {/* 桌面端常驻侧栏（≤767px 由 CSS 隐藏） */}
      <div className="sidebar-desktop">
        <SidebarContent brand={brand} collapsed={collapsed} onToggleCollapsed={toggleCollapsed} isDrawer={false}
          layout={layout} onApply={apply} onOpenSearch={() => setSearchOpen(true)} />
      </div>
      {/* 移动端抽屉（恒为展开形态） */}
      <MobileDrawer open={mobileOpen} onClose={closeMobile} ariaLabel={t('导航菜单')} className="sidebar-drawer">
        <SidebarContent brand={brand} collapsed={false} onToggleCollapsed={toggleCollapsed} isDrawer
          layout={layout} onApply={apply} onNavigate={closeMobile} onOpenSearch={() => { closeMobile(); setSearchOpen(true); }} />
      </MobileDrawer>
      <MobilePrimaryNav admin={admin} />
      {searchOpen && <GlobalSearchEntry onClose={closeSearch} navItems={SEARCH_ITEMS} />}
    </>
  );
}
