/**
 * 侧边栏布局（平铺菜单 + 单项显隐）的唯一数据口径。
 *
 * ── 为什么单独成模块 ────────────────────────────────────────
 * 侧边栏本体（components/Sidebar.tsx）与 hooks（useSidebarLayout）
 * 都要读同一份「默认布局 + 校验」规则。模型集中在这里，两侧都从它取。
 *
 * ── 存的是什么 ──────────────────────────────────────────────
 * `SidebarLayout = { hidden: string[] }`
 *   · hidden 是被单独隐藏的菜单 key 列表；
 *   · 顺序永远按 SIDEBAR_MENUS（唯一事实来源），不存盘；
 *   · 固定项（/settings）不可隐藏，normalize 时被剔除。
 *
 * ── 存在哪里：库是权威，localStorage 是首帧缓存 ───────────────
 * 权威副本在服务端（`GET/PUT /api/sidebar-layout`）。多设备 / 多 origin
 * 时 localStorage 天然隔离，只存本机会出现「在 A 处隐藏的菜单在 B 处照旧显示」。
 * 写：先缓存在本机，再依用户操作顺序推送；旧响应不能回滚新状态。
 * 读：同步读缓存画首帧，异步对库做同步（syncFromServer）。
 *
 * ── 向后兼容 ────────────────────────────────────────────────
 * 后端 schema 不动（不透明 JSON）。写盘时为兼容旧客户端，
 * 按 `{hidden: [...], groups: <默认占位>}` 写；读时只读 hidden。
 * 老存盘里的 groups 字段被静默忽略，不再参与渲染。
 */

import {
  LayoutDashboard, Satellite, KeyRound, Users, Wallet, ScrollText, Package, Tag,
  Settings, MessageSquare, Boxes, Bot, Headphones, UserRound,
  Route as RouteIcon, Flame, Sparkles, ListChecks, Puzzle,
  Receipt, ClipboardList, CalendarCheck, CalendarClock, Hammer, Wrench,
  type LucideIcon,
} from 'lucide-react';
import { classifyLayoutRead, createLayoutSyncGate } from './layout-sync-gate';

/** 一枚侧栏菜单。key = 路由 path（唯一、稳定）。 */
export interface SidebarMenu {
  key: string;
  /** 文案 key（中文原文，i18n 约定） */
  labelKey: string;
  icon: LucideIcon;
  /** 所属分组（名称由 SIDEBAR_GROUPS 定义） */
  group: SidebarGroupId;
  /** NavLink end（仅仪表盘 '/'） */
  end?: boolean;
  /** 仅管理员可见（展示层过滤，权限由后端强制） */
  adminOnly?: boolean;
  /**
   * 仅非管理员可见（管理员平时看「订单管理」全量订单，
   * 「我的订单」对他是重复入口，直接隐藏；普通用户不受影响）。
   * 与 adminOnly 互斥，同一菜单不要同时标两个。
   */
  hideForAdmin?: boolean;
  /** 固定项：不可隐藏 */
  fixed?: boolean;
}

/** 侧栏分组（照 Agent2API v3.7.4 的「概览 / 转发链路 / 诊断 / 系统」，末尾追加 AIGX 自有的「分发与商业化」）。 */
export type SidebarGroupId = 'overview' | 'forward' | 'diagnostics' | 'distribution' | 'system';

export interface SidebarGroup {
  id: SidebarGroupId;
  /** 分组名称（中文原文，i18n key；侧栏只用于无障碍标签） */
  labelKey: string;
}

/**
 * 分组顺序 = A2A `sidebar-layout.js` defaultLayout：
 *   概览 → 转发链路 → 诊断 → 系统。
 * AIGX 自有的商业化/运营菜单（密钥、用量、用户、订单、套餐、钱包、我的订单）
 * 不删除，单独保留在「分发与商业化」组（插在「概览」与「转发链路」之间），
 * 其余运营工具（运维/破甲/工单/兼容矩阵/设置/个人）归「系统」。
 */
export const SIDEBAR_GROUPS: SidebarGroup[] = [
  { id: 'overview', labelKey: '概览' },
  { id: 'distribution', labelKey: '分发与商业化' },
  { id: 'forward', labelKey: '转发链路' },
  { id: 'diagnostics', labelKey: '诊断' },
  { id: 'system', labelKey: '系统' },
];

/** 整份布局（平铺形态）。 */
export interface SidebarLayout {
  hidden: string[];
}

/* ─── 菜单表（唯一事实来源）─────────────────────────────── */

/**
 * 全部菜单（默认顺序、固定项标记都按这张表算）。
 *
 * 顺序与分组照 Agent2API v3.7.4 `sidebar-layout.js` MENUS/defaultLayout：
 *   概览 → 分发与商业化（AIGX 自有）→ 转发链路 → 诊断 → 系统。
 *
 * 为什么插件菜单只剩一个「插件」入口：用户反馈旧的「插件工作区」（六类 rail 壳 +
 * 子导航）在人机交互上「人不像人鬼不像鬼」——菜单被拆成 rail 子导航，看不到全貌。
 * 现在统一为 A2A 的「插件」单入口，旧的兼容矩阵等入口仍在其子导航里可达。
 */
export const SIDEBAR_MENUS: SidebarMenu[] = [
  // 概览（照 A2A：报表 / 对话 / 账号 / 签到中心）
  { key: '/', labelKey: '报表', icon: LayoutDashboard, end: true, group: 'overview' },
  { key: '/chat', labelKey: '对话', icon: MessageSquare, group: 'overview' },
  { key: '/dreamland', labelKey: '心动梦境', icon: Sparkles, group: 'overview' },
  // 「账号」= AIGX 的供应渠道 / 插件账号（A2A 把账号放概览组）
  { key: '/channels', labelKey: '账号', icon: Satellite, end: true, adminOnly: true, group: 'overview' },
  // 签到中心：A2A 固定项（页面归网关，能力归插件），与账号同级
  { key: '/channels/checkins', labelKey: '签到中心', icon: CalendarCheck, adminOnly: true, group: 'overview' },
  { key: '/pricing', labelKey: '模型价格', icon: Tag, group: 'overview' },
  // 分发与商业化（AIGX 自有，保留不删）
  { key: '/keys', labelKey: '网关 Key', icon: KeyRound, group: 'distribution' },
  { key: '/logs', labelKey: '请求日志', icon: ScrollText, group: 'distribution' },
  { key: '/users', labelKey: '用户管理', icon: Users, adminOnly: true, group: 'distribution' },
  { key: '/orders-admin', labelKey: '订单管理', icon: Receipt, adminOnly: true, group: 'distribution' },
  { key: '/products', labelKey: '套餐兑换', icon: Package, adminOnly: true, group: 'distribution' },
  { key: '/wallet', labelKey: '钱包', icon: Wallet, hideForAdmin: true, group: 'distribution' },
  // 管理员隐藏：管理员的订单统一去 /orders-admin「订单管理」（全量）看，
  // /my-orders 对他是重复入口；普通用户行为不变（只看自己的订单）。
  { key: '/my-orders', labelKey: '我的订单', icon: ClipboardList, hideForAdmin: true, group: 'distribution' },
  // 转发链路（照 A2A：路由 / 模型管理 / Agent / MCP & Skills…）
  { key: '/routing', labelKey: '路由', icon: RouteIcon, adminOnly: true, group: 'forward' },
  { key: '/model-manage', labelKey: '模型管理', icon: Boxes, adminOnly: true, group: 'forward' },
  { key: '/agent', labelKey: 'Agent 配置', icon: Bot, adminOnly: true, group: 'forward' },
  { key: '/tools', labelKey: 'MCP & Skills', icon: Wrench, adminOnly: true, group: 'forward' },
  // 诊断（照 A2A：定时任务 / 自动维护；AIGX 无独立「日志」「请求日志」分页，请求日志即 /logs）
  { key: '/scheduled-tasks', labelKey: '定时任务', icon: CalendarClock, adminOnly: true, group: 'diagnostics' },
  { key: '/maintenance', labelKey: '自动维护', icon: Hammer, adminOnly: true, group: 'diagnostics' },
  // 系统（照 A2A：插件 / 设置）+ AIGX 自有运营工具
  { key: '/plugins', labelKey: '插件', icon: Puzzle, adminOnly: true, group: 'system' },
  { key: '/plugin-compatibility', labelKey: '兼容矩阵', icon: ListChecks, adminOnly: true, group: 'system' },
  { key: '/purge', labelKey: '破甲控制台', icon: Flame, adminOnly: true, group: 'system' },
  { key: '/tickets', labelKey: '工单', icon: Headphones, group: 'system' },
  // 固定项：系统设置是全局入口，不允许被隐藏（隐藏了用户只能清缓存找回）
  { key: '/settings', labelKey: '设置', icon: Settings, adminOnly: true, fixed: true, group: 'system' },
  { key: '/profile', labelKey: '个人中心', icon: UserRound, group: 'system' },
];

const MENU_BY_KEY = new Map(SIDEBAR_MENUS.map((m) => [m.key, m]));
export const MENU_KEYS = SIDEBAR_MENUS.map((m) => m.key);

/** 菜单项（内置；没有 = undefined）。 */
export function menuOf(key: string): SidebarMenu | undefined {
  return MENU_BY_KEY.get(key);
}

/** 是不是认得的菜单键。 */
export function isMenuKey(key: unknown): key is string {
  return typeof key === 'string' && MENU_BY_KEY.has(key);
}

/** 是不是固定项。 */
export function isFixedMenu(key: string): boolean {
  return MENU_BY_KEY.get(key)?.fixed === true;
}

/**
 * 角色过滤（侧栏 / Ctrl+K 共用的唯一口径，导出以便单测）：
 *   · 管理员：隐藏 hideForAdmin 项（如「我的订单」），其它全见；
 *   · 普通用户：隐藏 adminOnly 项。
 * 只是展示层过滤，权限始终由后端强制。
 */
export function roleFilter(menus: SidebarMenu[], admin: boolean): SidebarMenu[] {
  return admin
    ? menus.filter((m) => !m.hideForAdmin)
    : menus.filter((m) => !m.adminOnly);
}

/* ─── 默认布局 ──────────────────────────────────────────── */

export function defaultLayout(): SidebarLayout {
  return { hidden: [] };
}

/** 深拷贝。 */
export function cloneLayout(layout: SidebarLayout): SidebarLayout {
  return { hidden: layout.hidden.slice() };
}

/**
 * 已删除菜单/页面的历史 key（2026-12 瘦身：插件管理、账号池、上游签到、
 * 独立诊断页等）。老存盘里可能还躺着它们；normalize 时一律剔除——
 * 它们不在 SIDEBAR_MENUS 里，isMenuKey 已经拦下，这里显式列出作为
 * 回归测试与排查的单一清单。
 */
export const LEGACY_MENU_KEYS: readonly string[] = [
  '/accounts',
  '/account-sessions',
  '/checkin',
  '/diagnostics',
  '/maintenance',
  // 旧「插件工作区」壳已废弃：入口统一为「插件」(/plugins)，rail 壳菜单不再存在
  '/plugin-workspace',
];

/**
 * 把任意来源的数据规整成合法布局。只做减法，不抛错 ——
 * 一份坏数据最多退回默认布局，不该让侧边栏整块消失。
 *
 * 规则：
 *   · 只认 hidden 字段（老存盘的 groups 被静默忽略）；
 *   · 不认识的菜单键（含 LEGACY_MENU_KEYS 里已删页面的 key）丢掉；
 *   · 固定项不可隐藏，从 hidden 里剔除；
 *   · 重复 key 去重。
 */
export function normalizeHidden(raw: unknown): SidebarLayout {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawHidden = Array.isArray(source.hidden) ? source.hidden : [];
  const hidden: string[] = [];
  for (const key of rawHidden) {
    if (LEGACY_MENU_KEYS.includes(key as string)) continue;
    if (isMenuKey(key) && !isFixedMenu(key) && !hidden.includes(key)) hidden.push(key);
  }
  return { hidden };
}

/* ─── 持久化：本地缓存 + 服务端权威 ──────────────────────── */

/** 首帧缓存的键（权威在服务端 `sidebarLayout:{user_id}`）。 */
export const STORAGE_KEY = 'aigx-sidebar-layout-v1';

/** 布局变更后广播的事件名（同源多实例同步用）。 */
export const LAYOUT_EVENT = 'aigx:sidebar-layout';

const syncGate = createLayoutSyncGate();

/** 读首帧缓存；无缓存 / 坏 JSON 一律退回默认布局。 */
export function readLayout(): SidebarLayout {
  try {
    const text = localStorage.getItem(STORAGE_KEY);
    if (!text) return defaultLayout();
    return normalizeHidden(JSON.parse(text));
  } catch {
    return defaultLayout();
  }
}

/**
 * 写布局：先写缓存（同步、立刻生效），再 fire-and-forget 推库。
 * pushRemote 由调用方注入（避免 lib ↔ api 循环依赖）。
 */
export function writeLayout(
  layout: SidebarLayout,
  pushRemote?: (layout: SidebarLayout) => Promise<unknown>,
): SidebarLayout {
  const normalized = normalizeHidden(layout);
  // 向后兼容：写盘时附带默认占位 groups，让旧客户端不至于拿到空数据
  const payload = { ...normalized, groups: defaultGroupsPlaceholder() };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    /* 存不下只影响下次启动，不影响本次会话 */
  }
  if (pushRemote) {
    void syncGate.write(() => pushRemote(payload)).catch((err: unknown) => {
      console.warn('侧边栏布局保存到服务端失败（本机已生效，其它设备看不到这次改动）:', err);
    });
  }
  return normalized;
}

/**
 * Refresh from the server, but never turn a missing or invalid response into a write.
 * A confirmed reset uses the default; missing personal preferences keep the local view.
 */
export async function syncFromServer(getRemote: () => Promise<unknown>): Promise<boolean> {
  const token = syncGate.readToken();
  if (!token) return false;
  let remote: unknown;
  try {
    remote = await getRemote();
  } catch {
    return false;
  }
  if (!syncGate.current(token)) return false;

  const result = classifyLayoutRead(remote);
  if (result.kind === 'ignore') return false;
  const incoming = result.kind === 'default' ? defaultLayout() : normalizeHidden(result.value);
  const incomingText = JSON.stringify(incoming);
  try {
    if (localStorage.getItem(STORAGE_KEY) === incomingText) return false;
    localStorage.setItem(STORAGE_KEY, incomingText);
  } catch {
    // The in-process event still carries the verified layout if storage is unavailable.
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<SidebarLayout>(LAYOUT_EVENT, { detail: incoming }));
  }
  return true;
}

/**
 * 默认占位 groups：写盘时附带，兼容旧客户端读到空 groups 时崩溃。
 * 内容是四分组结构（仅形状，不参与新客户端渲染——新客户端按
 * SIDEBAR_MENUS.group + SIDEBAR_GROUPS 现算）。
 */
function defaultGroupsPlaceholder(): unknown[] {
  return SIDEBAR_GROUPS.map((g) => ({
    id: `g-${g.id}`,
    label: g.labelKey,
    custom: false,
    hidden: false,
    items: MENU_KEYS.filter((k) => menuOf(k)?.group === g.id),
  }));
}

/* ─── 变更 ─────────────────────────────────────────────── */

/** 设置某个菜单的显隐；固定项永远可见（返回 null）。 */
export function setItemHidden(
  layout: SidebarLayout,
  key: string,
  hidden: boolean,
): SidebarLayout | null {
  if (isFixedMenu(key) && hidden) return null;
  const index = layout.hidden.indexOf(key);
  if (hidden && index < 0) {
    const next = cloneLayout(layout);
    next.hidden.push(key);
    return next;
  }
  if (!hidden && index >= 0) {
    const next = cloneLayout(layout);
    next.hidden.splice(index, 1);
    return next;
  }
  return null;
}
