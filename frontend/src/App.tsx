import React, { lazy, Suspense, useEffect } from 'react';
import { Routes, Route, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import Sidebar from './components/Sidebar';
import StatusLine from './components/StatusLine';
import VersionGuardBanner from './components/VersionGuardBanner';
import ErrorBoundary from './components/ErrorBoundary';
import RouteErrorPage from './components/RouteErrorPage';
import PermissionDenied from './components/PermissionDenied';
import { ToastProvider } from './components/Toast';
import { isAdmin } from './lib/utils';
import { getString } from './lib/storage';
import { STORAGE_KEYS } from './lib/storage-keys';
import { useMobileColumns } from './hooks/useMobileColumns';
import { start as startCaptchaPool, stop as stopCaptchaPool } from './lib/zcodeCaptchaPool';
import Login from './pages/Login';
import Register from './pages/Register';
import Dashboard from './pages/Dashboard';

const { AUTH } = STORAGE_KEYS;

// 路由级懒加载：首屏只拉 Dashboard 相关代码，管理页按需加载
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

const Keys = lazyPage(() => import('./pages/Keys'));
const Users = lazyPage(() => import('./pages/Users'));
const Wallet = lazyPage(() => import('./pages/Wallet'));
const Settings = lazyPage(() => import('./pages/Settings'));
const Profile = lazyPage(() => import('./pages/Profile'));
const Logs = lazyPage(() => import('./pages/Logs'));
const Products = lazyPage(() => import('./pages/Products'));
const Gateways = lazyPage(() => import('./pages/Gateways'));
const Chat = lazyPage(() => import('./pages/Chat'));
// 心动梦境：角色卡馆（挑角色 → 建会话 → 进聊天）
const Dreamland = lazyPage(() => import('./pages/Dreamland'));

const ModelManage = lazyPage(() => import('./pages/ModelManage'));
// 路由域独立成页（#40）：分层档案 + 预演 + 回放 + 粘滞需要同屏上下文
const Routing = lazyPage(() => import('./pages/Routing'));
const PurgeConsole = lazyPage(() => import('./pages/PurgeConsole'));
const Maintenance = lazyPage(() => import('./pages/Maintenance'));
const Prompts = lazyPage(() => import('./pages/Prompts'));
const Agent = lazyPage(() => import('./pages/Agent'));
const Tickets = lazyPage(() => import('./pages/Tickets'));
const Plugins = lazyPage(() => import('./pages/Plugins'));
// 工具服务（A2A v3.5.0-beta.1 对齐）：Skill / MCP 接入、搜索提供商密钥、视觉分析绑定
const ToolsPage = lazyPage(() => import('./pages/ToolsPage'));
// 客户视角「模型价格」页（登录可见，非 admin）：价格/货币/单位换算纯前端展示
const ModelPricePage = lazyPage(() => import('./pages/ModelPricePage'));
// 订单：管理端统一视图（充值单 + 订阅单双 Tab）/ 用户端「我的订单」
const Orders = lazyPage(() => import('./pages/Orders'));
const MyOrders = lazyPage(() => import('./pages/MyOrders'));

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
  // 系统设置「账户」Tab 已移除：改密与 must_change_password 清标记统一在个人中心
  if (params.get('tab') === 'account') return <Navigate to="/profile" replace />;
  return <AdminRoute><Settings /></AdminRoute>;
}

function ModelManageRoute(): JSX.Element {
  const [params] = useSearchParams();
  // 「元信息覆盖」Tab 已并入模型目录：旧链接落到目录，其余参数原样保留
  if (params.get('tab') === 'meta') {
    const next = new URLSearchParams(params);
    next.set('tab', 'catalog');
    return <Navigate to={`/model-manage?${next.toString()}`} replace />;
  }
  return <AdminRoute><ModelManage /></AdminRoute>;
}

/** 懒加载页面兜底骨架（与全局 loading 视觉一致） */
function PageFallback(): JSX.Element {
  return <div className="loading">Loading…</div>;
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
      <Sidebar />
      {/* /chat 与 /agent 同构走内容流：main-content 高度由内容撑，
          输入条紧随最后一条消息（不再被 100vh 钉死在视口底——用户反馈
          「输入框太靠下、模型看不见」）。历史抽屉的高度来自 .pg-shell 的
          100%，在 auto 父级里退化为内容高度，抽屉自身 CSS 已按该形态
          适配（.sd-root.sidebar 高度由外层 flex 决定，随内容伸缩）。 */}
      <main
        className="main-content"
        key={location}
      >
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
  return children;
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

/**
 * ZCode 验证码令牌池的后台铸造器（管理端登录后自启）。
 *
 * ── 为什么不放在设置页 ────────────────────────────────────────
 * 令牌是**转发链路**的输入（活动套餐通道每条请求都要一枚），而用户不会为了
 * 发请求先去开着设置页。挂在这里 = 管理端一登录就开始守着。
 *
 * ── 为什么不能用 `useEffect([])` ───────────────────────────────
 * 登录是**客户端跳转**（`Login.tsx` 里 `navigate('/')`），App 不会重挂载 ——
 * 一个空依赖的 effect 只在首屏跑一次，那时还没登录，于是「不启动」的结论
 * 会被记一辈子。所以这里 `useLocation()` 订阅路由：登录/登出走客户端跳转时
 * 把 `active` 重新算一遍。
 *
 * 代价是每次路由变化都会 `stop()` + `start()` 一次 —— 两者都是幂等的
 * （`stop` 只清计时器、`start` 只重排一次），不会漏掉循环。
 *
 * 非管理员不启动：这些接口都是管理接口，普通用户每轮只换回一条 401。
 * 没有 ZCode 账号时铸造器自己退让不铸（网关的 `needsTokens` 判据）。
 */
function CaptchaPoolRunner(): null {
  const { pathname } = useLocation();
  const active = isAuthenticated() && isAdmin();
  useEffect(() => {
    if (!active) return undefined;
    startCaptchaPool();
    return () => stopCaptchaPool();
  }, [active, pathname]);
  return null;
}

/**
 * FE-21：`/account-sessions?account=<id>` 重定向必须保留 query ——
 * 原实现 `<Navigate to="/channels?tab=accounts">` 把 `account` 丢了，
 * 路由页「账号设置」深链永远落不到目标账号。
 */
function AccountSessionsRedirect(): JSX.Element {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  params.set('tab', 'accounts');
  return <Navigate to={`/channels?${params.toString()}`} replace />;
}

export default function App(): JSX.Element {
  useMobileColumns();
  return (
    <ErrorBoundary>
      <ToastProvider>
        <CaptchaPoolRunner />
        <VersionGuardBanner />
        <Routes>
          <Route path="/login" element={<PublicRoute><Login /></PublicRoute>} />
          <Route path="/register" element={<PublicRoute><Register /></PublicRoute>} />
          <Route path="/" element={<ProtectedLayout><Dashboard /></ProtectedLayout>} />
          <Route path="/accounts" element={<Navigate to="/channels" replace />} />
          {/* 供应商页：统一列表（providers）+ 账号池 / 健康 / 签到 子 Tab */}
          <Route path="/channels" element={<AdminRoute><Gateways /></AdminRoute>} />
          <Route
            path="/account-sessions"
            element={<AccountSessionsRedirect />}
          />
          {/* 网络代理已并入系统设置「网络代理」Tab，旧路由重定向防书签失效 */}
          <Route path="/proxy-pool" element={<Navigate to="/settings?tab=proxy-pool" replace />} />
          <Route path="/keys" element={<ProtectedLayout><Keys /></ProtectedLayout>} />
          {/* 已合并的旧路由 → 重定向到合并后位置 */}
          <Route path="/mappings" element={<Navigate to="/channels" replace />} />
          {/* 客户视角模型价格页（登录可见，非 admin）：/pricing 原为占位重定向，
              现为真实页面。倍率配置仍在 /model-manage?tab=ratio（管理视角）。 */}
          <Route path="/pricing" element={<ProtectedLayout><ModelPricePage /></ProtectedLayout>} />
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
          <Route path="/logs" element={<ProtectedLayout><Logs /></ProtectedLayout>} />
          {/* 套餐与兑换码合并为单页双 Tab；旧路由重定向防书签失效 */}
          <Route path="/products" element={<AdminRoute><Products /></AdminRoute>} />
          <Route path="/redemptions" element={<Navigate to="/products?tab=redemptions" replace />} />
          <Route path="/plans" element={<Navigate to="/products" replace />} />
          <Route path="/playground" element={<Navigate to="/chat" replace />} />
          <Route path="/chat" element={<ProtectedLayout><Chat /></ProtectedLayout>} />
          <Route path="/dreamland" element={<ProtectedLayout><Dreamland /></ProtectedLayout>} />
          {/* 网络层管理已并入系统设置运维 tab，旧路由重定向防书签失效 */}
          <Route path="/network-layer" element={<Navigate to="/settings" replace />} />
          {/* 模型管理（供应商 + 账号池合流，admin）：旧的 /model-presets 目录页并入此处 */}
          <Route path="/model-manage" element={<ModelManageRoute />} />
          <Route path="/model-presets" element={<Navigate to="/model-manage" replace />} />
          <Route path="/prompts" element={<ProtectedLayout><Prompts /></ProtectedLayout>} />
          {/* 路由域（#40）：配置（分层档案/基础策略/预演）+ 回放 + 粘滞单页多模式；
              原先挂在 /settings?tab=routing，独立成页后旧入口已下线 */}
          <Route path="/routing" element={<AdminRoute><Routing /></AdminRoute>} />
          {/* 破甲控制台：请求治理总控（只对管理员开放） */}
          <Route path="/purge" element={<AdminRoute><PurgeConsole /></AdminRoute>} />
          <Route path="/settings" element={<SettingsRoute />} />
          <Route path="/agent" element={<AdminRoute><Agent /></AdminRoute>} />
          {/* 自动维护：顶级页（beta.7 对齐上游） */}
          <Route path="/maintenance" element={<AdminRoute><Maintenance /></AdminRoute>} />
          {/* 限流：已并入系统设置「限流」Tab，旧路由重定向防书签失效 */}
          <Route path="/limit" element={<Navigate to="/settings?tab=limit" replace />} />
          {/* 签到中心已并入供应商页「签到」Tab（旧路由重定向防书签失效） */}
          <Route path="/checkin" element={<Navigate to="/channels?tab=checkin" replace />} />
          {/* 定时任务已升级为顶级「自动维护」页（旧路由重定向防书签失效） */}
          <Route path="/scheduled-tasks" element={<Navigate to="/maintenance" replace />} />
          {/* 系统诊断并入供应商页「健康」Tab（07 E.3：诊断三件套全部以渠道
              为粒度）；独立路由重定向防书签失效 */}
          <Route path="/diagnostics" element={<Navigate to="/channels?tab=health" replace />} />
          {/* 接入文档并入 API 密钥页第二 Tab（07 E.3：密钥与文档是同一件事的
              两半——拿 key → 怎么填）。原 /docs 是管理员专属，并入后文档 Tab
              对全员可见（面板内部按角色分层）；旧路由重定向防书签失效 */}
          <Route path="/docs" element={<Navigate to="/keys?tab=docs" replace />} />
          {/* 插件管理（契约对齐 Agent2API；后端建设中整页降级空态） */}
          <Route path="/plugins" element={<AdminRoute><Plugins /></AdminRoute>} />
          {/* 工具服务（MCP & Skills / 搜索提供商 / 视觉分析绑定） */}
          <Route path="/tools" element={<AdminRoute><ToolsPage /></AdminRoute>} />
          <Route path="/tickets" element={<ProtectedLayout><Tickets /></ProtectedLayout>} />
          <Route path="/profile" element={<ProtectedLayout><Profile /></ProtectedLayout>} />
          <Route path="*" element={<RouteErrorPage status={404} />} />
        </Routes>
      </ToastProvider>
    </ErrorBoundary>
  );
}
