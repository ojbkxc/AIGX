import React, { lazy, Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import { Routes, Route, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import Sidebar from './components/Sidebar';
import StatusLine from './components/StatusLine';
import QuotaRateNotice from './components/QuotaRateNotice';
import VersionGuardBanner from './components/VersionGuardBanner';
import ErrorBoundary from './components/ErrorBoundary';
import RouteErrorPage from './components/RouteErrorPage';
import PermissionDenied from './components/PermissionDenied';
import OpsWorkspace from './components/OpsWorkspace';
import { ToastProvider } from './components/Toast';
import { isAdmin } from './lib/utils';
import { getString } from './lib/storage';
import { STORAGE_KEYS } from './lib/storage-keys';
import { resolveSettingsLocation } from './lib/settings-navigation';
import { useMobileColumns } from './hooks/useMobileColumns';
// 引导向导只在首次登录时按需加载，不进入受保护壳层的首屏 chunk。
const OnboardingWizard = lazyPage(() => import('./components/OnboardingWizard'));

import { PLUGIN_PAGES } from './lib/pluginStatus';
import { checkinBatchMonitor } from './api/checkinBatchMonitor';
import { PluginWorkspaceLayout } from './components/PluginWorkspaceTabs';
const { AUTH } = STORAGE_KEYS;
const QUOTA_CONVERSION_ROUTES = new Set(['/', '/dashboard', '/keys', '/logs', '/profile', '/users', '/products']);

// 按入口加载页面，直接进入聊天或管理页时不下载报表和登录表单。
//
// `lazyPage`：chunk 加载失败时自动重试一次。常见触发场景是发布新版本后
// 旧 chunk 被替换（哈希文件名变了），用户停在旧页面点菜单 → 请求旧 chunk
// 404 → React.lazy 抛出 → 整页白屏。重试一次通常能命中新 chunk；仍失败
// 则交给页面级 ErrorBoundary 显示可读提示（Sidebar 还在，能切到别的页）。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyComponent = React.ComponentType<any>;

function lazyPage(loader: () => Promise<{ default: AnyComponent }>) {
  return lazy(() =>
    loader().catch(
      () =>
        new Promise<{ default: AnyComponent }>((resolve) =>
          setTimeout(() => resolve(loader()), 300),
        ),
    ),
  );
}

const Dashboard = lazyPage(() => import('./pages/Dashboard'));
const Login = lazyPage(() => import('./pages/Login'));
const Register = lazyPage(() => import('./pages/Register'));
const LegalPage = lazyPage(() => import('./pages/LegalPage'));
const Keys = lazyPage(() => import('./pages/Keys'));
const Users = lazyPage(() => import('./pages/Users'));
const Wallet = lazyPage(() => import('./pages/Wallet'));
const AdminWalletLedger = lazyPage(() => import('./pages/AdminWalletLedger'));
const Settings = lazyPage(() => import('./pages/Settings'));
const Profile = lazyPage(() => import('./pages/Profile'));
const Logs = lazyPage(() => import('./pages/Logs'));
const Products = lazyPage(() => import('./pages/Products'));
const CheckinCenterPage = lazyPage(() => import('./pages/checkin/CheckinCenterPage'));
const Gateways = lazyPage(() => import('./pages/Gateways'));
const Chat = lazyPage(() => import('./pages/Chat'));
const ImageStudio = lazyPage(() => import('./pages/ImageStudio'));
// 心动梦境：角色卡馆（挑角色 → 建会话 → 进聊天）
const Dreamland = lazyPage(() => import('./pages/Dreamland'));

function DreamlandConversation(): JSX.Element {
  const { dreamlandSessionId } = useParams();
  const navigate = useNavigate();
  if (!dreamlandSessionId) return <Navigate to="/dreamland" replace />;
  return (
    <Chat
      dreamlandSessionId={dreamlandSessionId}
      openDreamlandSession={(id: string) => navigate(`/dreamland/conversation/${encodeURIComponent(id)}`)}
    />
  );
}

const ModelManage = lazyPage(() => import('./pages/ModelManage'));
// 模型审核：原「供应渠道 → 模型审核」并入 /model-manage?tab=review（组 1 / #25）。
const ModelReviewPage = lazyPage(() => import('./pages/models/ModelReviewPage'));
// 路由域独立成页（#40）：分层档案 + 预演 + 回放 + 粘滞需要同屏上下文
const Routing = lazyPage(() => import('./pages/Routing'));
const PurgeConsole = lazyPage(() => import('./pages/PurgeConsole'));
const Prompts = lazyPage(() => import('./pages/Prompts'));
const Agent = lazyPage(() => import('./pages/Agent'));
const Tickets = lazyPage(() => import('./pages/Tickets'));
// 工具服务（A2A v3.5.0-beta.1 对齐）：Skill / MCP 接入、搜索提供商密钥、视觉分析绑定
const ToolsPage = lazyPage(() => import('./pages/ToolsPage'));
// 客户视角「模型价格」页（登录可见，非 admin）：价格/货币/单位换算纯前端展示
const ModelPricePage = lazyPage(() => import('./pages/ModelPricePage'));
// 订单：管理端统一视图（充值单 + 订阅单双 Tab）/ 用户端「我的订单」
const Orders = lazyPage(() => import('./pages/Orders'));
const MyOrders = lazyPage(() => import('./pages/MyOrders'));
// 插件中心总览与兼容矩阵（P8）：统一状态与可行动下一步，独立于各模块操作页。
const PluginInstallations = lazyPage(() => import('./pages/PluginInstallations'));
// 定时任务页（A2A v3.7.4 scheduled-jobs-page 1:1）：任务实例 / 任务插件双 tab
// （此页自带双 tab，不套插件工作区 tab 壳）。
const ScheduledTasksPage = lazyPage(() => import('./pages/ScheduledTasksPage'));
const PluginOverview = lazyPage(() => import('./pages/PluginOverview'));
const PluginCompatibilityMatrix = lazyPage(() => import('./pages/PluginCompatibilityMatrix'));
// 插件工作区（旧六类 rail 壳，用户反馈交互割裂）：仅保留为兼容重定向，不再渲染。
// 新入口统一为 A2A「插件」单页（pages/plugins）。
const PluginsPage = lazyPage(() => import('./pages/plugins'));
const Maintenance = lazyPage(() => import('./pages/Maintenance'));
const PluginAccountsPage = lazyPage(() => import('./pages/accounts/PluginAccountsPage'));
const PluginSystemCompatibility = lazyPage(() => import('./pages/PluginSystemCompatibility'));

/** 旧 /plugin-workspace[/:rail] → /plugins（:rail 透传为 ?rail=，便于直达对应视图） */
function PluginWorkspaceRedirect(): JSX.Element {
  const { rail } = useParams();
  const target = rail ? `/plugins?rail=${encodeURIComponent(rail)}` : '/plugins';
  return <Navigate to={target} replace />;
}

/**
 * 「插件工作台」六子 tab 壳的 /channels 入口：账号 tab = `?tab=provider-accounts`。
 * 账号页是插件工作台自己的页面（A2A accounts 菜单 1:1），与 AIGX 供应渠道页
 * 无关——不再经 Gateways 渲染（那样会带出「供应渠道」页头与页签）。
 * 其它 tab（providers / health / plugin-accounts）是供应渠道页自身，不套该壳。
 */
function ChannelsWorkspaceShell(): JSX.Element {
  const [params] = useSearchParams();
  if (params.get('tab') === 'provider-accounts') return <PluginWorkspaceLayout><PluginAccountsPage /></PluginWorkspaceLayout>;
  // 旧「供应渠道 → 模型审核」tab 已并入 /model-manage?tab=review；旧链接保留 account/model/fromProvider。
  if (params.get('tab') === 'plugin-accounts') {
    const next = new URLSearchParams(params);
    next.set('tab', 'review');
    return <Navigate to={`/model-manage?${next.toString()}`} replace />;
  }
  return <Gateways />;
}

/**
 * 带查询参数重定向的路由包装。
 *
 * 为什么不用 `<Navigate>` 字面量：这些旧入口（bookmark / 外部链接）形如
 * `/settings?tab=account`，目标 URL 由「当前路径 + 迁移后的 tab 值」拼成，
 * 且必须保留其余参数（如 `/model-manage?channel_id=x&tab=meta` 的筛选口径）。
 * React Router 的 `<Navigate>` 一旦加上就不会再渲染子路由，包一层组件按
 * `useSearchParams()` 判断即可精确命中「只有这个 tab 才跳」的语义。
 */
function SettingsRoute(): JSX.Element {
  const [params] = useSearchParams();
  const { destination } = resolveSettingsLocation(params);
  if (destination) return <Navigate to={destination} replace />;
  return <AdminRoute><Settings /></AdminRoute>;
}

function PricingRoute(): JSX.Element {
  const [params] = useSearchParams();
  return <ModelPricePage modelPreset={params.get('model') ?? ''} />;
}

function ModelManageRoute(): JSX.Element {
  const [params] = useSearchParams();
  if (params.get('tab') === 'ratio') {
    const next = new URLSearchParams(params);
    next.set('tab', 'billing');
    next.set('section', 'ratios');
    return <Navigate to={`/products?${next.toString()}`} replace />;
  }
  // 「元信息覆盖」Tab 已并入模型目录：旧链接落到目录，其余参数原样保留
  if (params.get('tab') === 'meta') {
    const next = new URLSearchParams(params);
    next.set('tab', 'catalog');
    return <Navigate to={`/model-manage?${next.toString()}`} replace />;
  }
  // 模型审核并入本页（原 /channels?tab=plugin-accounts）
  if (params.get('tab') === 'review') {
    return <AdminRoute><ModelReviewPage /></AdminRoute>;
  }
  return <AdminRoute><ModelManage /></AdminRoute>;
}

/** 懒加载页面兜底骨架（与全局 loading 视觉一致） */
function PageFallback(): JSX.Element {
  const { t } = useTranslation();
  return <div className="loading" role="status">{t('加载中…')}</div>;
}

function isAuthenticated(): boolean {
  const token = getString(AUTH.TOKEN);
  const expiresAt = getString(AUTH.EXPIRES_AT);
  if (!token || !expiresAt) return false;
  return Date.now() < parseInt(expiresAt, 10);
}

interface ProtectedLayoutProps {
  children: React.ReactNode;
}

function ProtectedLayout({ children }: ProtectedLayoutProps) {
  const { t } = useTranslation();
  const location = window.location.pathname;
  if (!isAuthenticated()) {
    return <Navigate to="/login" replace />;
  }
  // 首登强制改密：内置管理员初始密码是公开弱口令，登录后写 must_change_password
  // 标记。只在登录时跳一次不够——用户点侧边栏就能绕开，弱口令长期留着。
  // 这里做路由级拦截：除 /profile 外一律送回改密页（改密成功后标记被清除）。
  if (getString(AUTH.MUST_CHANGE_PASSWORD) && location !== '/profile') {
    return <Navigate to="/profile?force_password=1" replace />;
  }
  return (
    <div className="app-container">
      <a className="shell-skip-link" href="#app-main" onClick={(event) => {
        event.preventDefault();
        document.getElementById('app-main')?.focus();
      }}>{t('跳到主要内容')}</a>
      <Sidebar />
      {/* /chat 与 /agent 同构走内容流：main-content 高度由内容撑，
          输入条紧随最后一条消息（不再被 100vh 钉死在视口底——用户反馈
          「输入框太靠下、模型看不见」）。历史抽屉的高度来自 .pg-shell 的
          100%，在 auto 父级里退化为内容高度，抽屉自身 CSS 已按该形态
          适配（.sd-root.sidebar 高度由外层 flex 决定，随内容伸缩）。 */}
      <main
        className="main-content"
        id="app-main"
        tabIndex={-1}
        key={location}
      >
        {QUOTA_CONVERSION_ROUTES.has(location) && <QuotaRateNotice />}
        <div className="page-fade-enter">
          {/* 页面级边界：单个页面渲染异常/懒加载失败只影响内容区，
              Sidebar 保持可用，用户能切到别的页 —— 而不是整页白屏。 */}
          <ErrorBoundary variant="inline">
            <Suspense fallback={<PageFallback />}>{children}</Suspense>
          </ErrorBoundary>
        </div>
      </main>
      {/* 底部常驻状态行：仅 admin 可见（内部自行判断），普通用户不渲染 */}
      <StatusLine />
      <Suspense fallback={null}><OnboardingWizard /></Suspense>
    </div>
  );
}

interface PublicRouteProps {
  children: React.ReactNode;
}

function PublicRoute({ children }: PublicRouteProps) {
  if (isAuthenticated()) {
    return <Navigate to="/" replace />;
  }
  return <Suspense fallback={<PageFallback />}>{children}</Suspense>;
}

interface AdminRouteProps {
  children: React.ReactNode;
}

/**
 * AdminRoute — 管理端路由守卫。
 * 非管理员直接渲染友好提示页，不触发管理接口，避免 401 误踢登录态。
 */
function AdminRoute({ children }: AdminRouteProps) {
  if (!isAdmin()) {
    return <ProtectedLayout><PermissionDenied /></ProtectedLayout>;
  }
  return <ProtectedLayout>{children}</ProtectedLayout>;
}

export default function App(): JSX.Element {
  useMobileColumns();
  return (
    <ErrorBoundary>
      <ToastProvider>
        <VersionGuardBanner />
        <Routes>
          <Route path="/login" element={<PublicRoute><Login /></PublicRoute>} />
          <Route path="/register" element={<PublicRoute><Register /></PublicRoute>} />
          <Route path="/terms" element={<Suspense fallback={<PageFallback />}><LegalPage key="terms" kind="terms" /></Suspense>} />
          <Route path="/privacy" element={<Suspense fallback={<PageFallback />}><LegalPage key="privacy" kind="privacy" /></Suspense>} />
          <Route path="/" element={<ProtectedLayout><Dashboard /></ProtectedLayout>} />
          {/* 供应商页：统一列表（providers）+ 健康子 Tab；账号 tab 套「插件工作台」子 tab 壳 */}
          <Route path="/channels/checkins" element={<AdminRoute><PluginWorkspaceLayout><CheckinCenterPage batchMonitor={checkinBatchMonitor} /></PluginWorkspaceLayout></AdminRoute>} />
          <Route path="/channels" element={<AdminRoute><ChannelsWorkspaceShell /></AdminRoute>} />
          {/* 账号池已下线：旧书签落到供应商列表（不再有 accounts 子 Tab） */}
          <Route path="/accounts" element={<Navigate to="/channels" replace />} />
          <Route path="/account-sessions" element={<Navigate to="/channels" replace />} />
          {/* 旧代理池书签打开同一个管理面板。 */}
          <Route path="/proxy-pool" element={<Navigate to="/routing?tab=proxy" replace />} />
          <Route path="/keys" element={<ProtectedLayout><Keys /></ProtectedLayout>} />
          {/* 已合并的旧路由 → 重定向到合并后位置 */}
          <Route path="/mappings" element={<Navigate to="/channels" replace />} />
          {/* 客户视角模型价格页（登录可见，非 admin）：/pricing 原为占位重定向，
              现为真实页面。倍率配置仍在 /model-manage?tab=ratio（管理视角）。 */}
          <Route path="/pricing" element={<ProtectedLayout><PricingRoute /></ProtectedLayout>} />
          {/* 用户分组的旧入口：真实位置在「套餐与兑换码 → 计费设置 → 用户分组」
        （v1.0.93 从设置页迁出后这里一度重定向到 /settings，而设置页已经没有
        用户分组了 —— 落地即「查无此项」）。直接落到计费设置 Tab。 */}
    <Route path="/groups" element={<Navigate to="/products?tab=billing" replace />} />
          <Route path="/orders-admin" element={<AdminRoute><Orders /></AdminRoute>} />
          {/* 用户「我的订单」：充值单 + 订阅单双 Tab；旧 /orders 落到我的订单 */}
          <Route path="/my-orders" element={<ProtectedLayout><MyOrders /></ProtectedLayout>} />
          <Route path="/orders" element={<Navigate to="/my-orders" replace />} />
          {/* 易支付 / OAuth 登录 / 通知 已并入系统设置对应 Tab，旧路由重定向防书签失效 */}
          <Route path="/epay" element={<Navigate to="/settings?tab=epay" replace />} />
          <Route path="/oauth" element={<Navigate to="/settings?tab=oauth" replace />} />
          <Route path="/notify" element={<Navigate to="/settings?tab=notifications" replace />} />
          <Route path="/security" element={<Navigate to="/settings" replace />} />
          <Route path="/ip-management" element={<Navigate to="/settings" replace />} />
          <Route path="/users" element={<AdminRoute><Users /></AdminRoute>} />
          <Route path="/wallet" element={<ProtectedLayout><Wallet /></ProtectedLayout>} />
          <Route path="/wallet-ledger/:userId" element={<AdminRoute><AdminWalletLedger /></AdminRoute>} />
          <Route path="/logs" element={<ProtectedLayout><Logs /></ProtectedLayout>} />
          {/* 套餐与兑换码合并为单页双 Tab；旧路由重定向防书签失效 */}
          <Route path="/products" element={<AdminRoute><Products /></AdminRoute>} />
          <Route path="/redemptions" element={<Navigate to="/products?tab=redemptions" replace />} />
          <Route path="/plans" element={<Navigate to="/products" replace />} />
          <Route path="/playground" element={<Navigate to="/chat" replace />} />
          <Route path="/chat" element={<ProtectedLayout><Chat /></ProtectedLayout>} />
          <Route path="/chat/images" element={<ProtectedLayout><ImageStudio /></ProtectedLayout>} />
          <Route path="/dreamland" element={<ProtectedLayout><Dreamland /></ProtectedLayout>} />
          <Route path="/dreamland/conversation/:dreamlandSessionId" element={<ProtectedLayout><DreamlandConversation /></ProtectedLayout>} />
          {/* 网络层管理已并入系统设置运维 tab，旧路由重定向防书签失效 */}
          <Route path="/network-layer" element={<Navigate to="/settings" replace />} />
          {/* 模型管理（供应商模型统一管理，admin）：旧的 /model-presets 目录页并入此处 */}
          <Route path="/model-manage" element={<ModelManageRoute />} />
          <Route path="/model-presets" element={<Navigate to="/model-manage" replace />} />
          <Route path="/prompts" element={<ProtectedLayout><Prompts /></ProtectedLayout>} />
          {/* 路由域（#40）：配置（分层档案/基础策略/预演）+ 回放 + 粘滞单页多模式；
              原先挂在 /settings?tab=routing，独立成页后旧入口已下线 */}
          <Route path="/routing" element={<AdminRoute><PluginWorkspaceLayout><Routing /></PluginWorkspaceLayout></AdminRoute>} />
          {/* 破甲控制台：请求治理总控（只对管理员开放） */}
          <Route path="/purge" element={<AdminRoute><PurgeConsole /></AdminRoute>} />
          <Route path="/settings" element={<SettingsRoute />} />
          <Route element={<AdminRoute><OpsWorkspace /></AdminRoute>}>
            <Route path="/agent" element={<Agent />} />
            <Route path="/tools" element={<ToolsPage />} />
          </Route>
          {/* 自动维护：A2A 侧栏「诊断 → 自动维护」独立可达页（pages/Maintenance.tsx）；
              单页维护面板在设置「关于与更新 → 自动维护」区块仍就地可看。 */}
          <Route path="/maintenance" element={<AdminRoute><PluginWorkspaceLayout><Maintenance /></PluginWorkspaceLayout></AdminRoute>} />
          {/* 限流：已并入系统设置「限流」Tab，旧路由重定向防书签失效 */}
          <Route path="/limit" element={<Navigate to="/settings?tab=limit" replace />} />
          {/* 上游签到独立管理页，保留原签到书签。 */}
          <Route path="/checkin" element={<Navigate to="/channels/checkins" replace />} />
          {/* 定时任务页（A2A scheduled）：任务实例 / 定时任务插件双 tab。 */}
          <Route path="/scheduled-tasks" element={<AdminRoute><PluginWorkspaceLayout><ScheduledTasksPage /></PluginWorkspaceLayout></AdminRoute>} />
          {/* 系统诊断并入供应商页「健康」Tab（07 E.3：诊断三件套全部以渠道
              为粒度）；独立路由重定向防书签失效 */}
          <Route path="/diagnostics" element={<Navigate to="/channels?tab=health" replace />} />
          {/* 接入文档并入 API 密钥页第二 Tab（07 E.3：密钥与文档是同一件事的
              两半——拿 key → 怎么填）。原 /docs 是管理员专属，并入后文档 Tab
              对全员可见（面板内部按角色分层）；旧路由重定向防书签失效 */}
          <Route path="/docs" element={<Navigate to="/keys?tab=docs" replace />} />
          {/* 插件：统一入口（A2A v3.7.4 插件页 1:1，替代旧「插件工作区」rail 壳）。 */}
          <Route path="/plugins" element={<AdminRoute><PluginWorkspaceLayout><PluginsPage /></PluginWorkspaceLayout></AdminRoute>} />
          {/* 旧插件工作区壳已废弃：一律重定向到 /plugins（:rail 透传为 ?rail=）。 */}
          <Route path="/plugin-workspace" element={<PluginWorkspaceRedirect />} />
          <Route path="/plugin-workspace/:rail" element={<PluginWorkspaceRedirect />} />
          <Route path="/plugin-center" element={<AdminRoute><PluginWorkspaceLayout><PluginOverview /></PluginWorkspaceLayout></AdminRoute>} />
          <Route path={PLUGIN_PAGES.center} element={<AdminRoute><PluginWorkspaceLayout><PluginInstallations /></PluginWorkspaceLayout></AdminRoute>} />
          <Route path={PLUGIN_PAGES.legacyMagpie} element={<AdminRoute><Navigate to={PLUGIN_PAGES.magpie} replace /></AdminRoute>} />
          <Route path={PLUGIN_PAGES.scheduledTasks} element={<AdminRoute><PluginWorkspaceLayout><ScheduledTasksPage /></PluginWorkspaceLayout></AdminRoute>} />
          <Route path="/plugin-compatibility" element={<AdminRoute><PluginWorkspaceLayout><PluginCompatibilityMatrix /></PluginWorkspaceLayout></AdminRoute>} />
          <Route path={PLUGIN_PAGES.system} element={<AdminRoute><PluginWorkspaceLayout><PluginSystemCompatibility /></PluginWorkspaceLayout></AdminRoute>} />
          <Route path="/tickets" element={<ProtectedLayout><Tickets /></ProtectedLayout>} />
          <Route path="/profile" element={<ProtectedLayout><Profile /></ProtectedLayout>} />
          <Route path="*" element={<RouteErrorPage status={404} />} />
        </Routes>
      </ToastProvider>
    </ErrorBoundary>
  );
}
