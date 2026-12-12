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
 * 写：先缓存（立刻生效、刷新不丢），再 fire-and-forget 推库；推失败只 warn。
 * 读：同步读缓存画首帧，异步对库做同步（syncFromServer）。
 *
 * ── 向后兼容 ────────────────────────────────────────────────
 * 后端 schema 不动（不透明 JSON）。写盘时为兼容旧客户端，
 * 按 `{hidden: [...], groups: <默认占位>}` 写；读时只读 hidden。
 * 老存盘里的 groups 字段被静默忽略，不再参与渲染。
 */

import {
  LayoutDashboard, Satellite, KeyRound, Users, Wallet, ScrollText, Package, Tag,
  Settings, MessageSquare, Boxes, BookOpen, Bot, Headphones, UserRound,
  Route as RouteIcon, Flame, Wrench, CalendarClock, Sparkles,
  Receipt, ClipboardList,
  type LucideIcon,
} from 'lucide-react';

/** 一枚侧栏菜单。key = 路由 path（唯一、稳定）。 */
export interface SidebarMenu {
  key: string;
  /** 文案 key（中文原文，i18n 约定） */
  labelKey: string;
  icon: LucideIcon;
  /** 所属分组（分组标题由 SIDEBAR_GROUPS 定义） */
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

/** 侧栏分组（四组：概览 / 网关与路由 / 分发与商业化 / 交互、调试与系统）。 */
export type SidebarGroupId = 'overview' | 'gateway' | 'distribution' | 'system';

export interface SidebarGroup {
  id: SidebarGroupId;
  /** 分组标题（中文原文，i18n key；渲染为 11px uppercase 弱化标题） */
  labelKey: string;
}

export const SIDEBAR_GROUPS: SidebarGroup[] = [
  { id: 'overview', labelKey: '概览' },
  { id: 'gateway', labelKey: '网关与路由' },
  { id: 'distribution', labelKey: '分发与商业化' },
  { id: 'system', labelKey: '交互、调试与系统' },
];

/** 整份布局（平铺形态）。 */
export interface SidebarLayout {
  hidden: string[];
}

/* ─── 菜单表（唯一事实来源）─────────────────────────────── */

/**
 * 全部菜单（默认顺序、固定项标记都按这张表算）。
 *
 * 顺序即侧栏渲染顺序（管理员视角），分四组：
 *   概览 → 网关与路由 → 分发与商业化 → 交互、调试与系统。
 */
export const SIDEBAR_MENUS: SidebarMenu[] = [
  // 概览
  { key: '/', labelKey: '仪表盘', icon: LayoutDashboard, end: true, group: 'overview' },
  { key: '/pricing', labelKey: '模型价格', icon: Tag, group: 'overview' },
  // 网关与路由
  { key: '/channels', labelKey: '供应商渠道', icon: Satellite, adminOnly: true, group: 'gateway' },
  { key: '/model-manage', labelKey: '模型管理', icon: Boxes, adminOnly: true, group: 'gateway' },
  { key: '/routing', labelKey: '路由', icon: RouteIcon, adminOnly: true, group: 'gateway' },
  // 分发与商业化
  { key: '/keys', labelKey: 'API 密钥', icon: KeyRound, group: 'distribution' },
  { key: '/logs', labelKey: '用量日志', icon: ScrollText, group: 'distribution' },
  // 管理 · 运营
  { key: '/users', labelKey: '用户管理', icon: Users, adminOnly: true, group: 'distribution' },
  { key: '/orders-admin', labelKey: '订单管理', icon: Receipt, adminOnly: true, group: 'distribution' },
  { key: '/products', labelKey: '套餐兑换', icon: Package, adminOnly: true, group: 'distribution' },
  // 个人（钱包 / 我的订单也在商业化分组）
  { key: '/wallet', labelKey: '钱包', icon: Wallet, group: 'distribution' },
  // 管理员隐藏：管理员的订单统一去 /orders-admin「订单管理」（全量）看，
  // /my-orders 对他是重复入口；普通用户行为不变（只看自己的订单）。
  { key: '/my-orders', labelKey: '我的订单', icon: ClipboardList, hideForAdmin: true, group: 'distribution' },
  // 交互、调试与系统
  // 心动梦境：角色卡馆（选角色 → 进对话）。与聊天相邻——都是「跟谁聊」的入口。
  { key: '/chat', labelKey: '聊天', icon: MessageSquare, group: 'system' },
  { key: '/dreamland', labelKey: '心动梦境', icon: Sparkles, group: 'system' },
  { key: '/prompts', labelKey: '提示词库', icon: BookOpen, group: 'system' },
  { key: '/tools', labelKey: 'MCP & Skills', icon: Wrench, adminOnly: true, group: 'system' },
  { key: '/agent', labelKey: 'AI 运维', icon: Bot, adminOnly: true, group: 'system' },
  { key: '/purge', labelKey: '破甲控制台', icon: Flame, adminOnly: true, group: 'system' },
  { key: '/maintenance', labelKey: '自动维护', icon: CalendarClock, adminOnly: true, group: 'system' },
  { key: '/tickets', labelKey: '工单', icon: Headphones, group: 'system' },
  // 固定项：系统设置是全局入口，不允许被隐藏（隐藏了用户只能清缓存找回）
  { key: '/settings', labelKey: '系统设置', icon: Settings, adminOnly: true, fixed: true, group: 'system' },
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
  '/plugins',
  '/accounts',
  '/account-sessions',
  '/checkin',
  '/diagnostics',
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

/** 最近一次本地写入时刻，用于躲开「自己刚写的还没到库」的竞态窗口。 */
let lastLocalWriteAt = 0;
const LOCAL_WRITE_GRACE_MS = 3000;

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
  pushRemote?: (layout: unknown) => Promise<unknown>,
): SidebarLayout {
  const normalized = normalizeHidden(layout);
  // 向后兼容：写盘时附带默认占位 groups，让旧客户端不至于拿到空数据
  const payload = { ...normalized, groups: defaultGroupsPlaceholder() };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    /* 存不下只影响下次启动，不影响本次会话 */
  }
  lastLocalWriteAt = Date.now();
  if (pushRemote) {
    void pushRemote(payload).catch((err: unknown) => {
      console.warn('侧边栏布局保存到服务端失败（本机已生效，其它设备看不到这次改动）:', err);
    });
  }
  return normalized;
}

/**
 * 从服务端拉一次布局并与缓存对齐。启动、窗口聚焦时调用。
 * getRemote / pushRemote 由调用方注入（避免 lib ↔ api 循环依赖）。
 * 返回 true 表示缓存被更新过。
 */
export async function syncFromServer(
  getRemote: () => Promise<unknown>,
  pushRemote: (layout: unknown) => Promise<unknown>,
): Promise<boolean> {
  if (Date.now() - lastLocalWriteAt < LOCAL_WRITE_GRACE_MS) return false;
  let remote: unknown;
  try {
    remote = await getRemote();
  } catch {
    return false; // 端点未就绪/离线：继续用缓存
  }
  if (Date.now() - lastLocalWriteAt < LOCAL_WRITE_GRACE_MS) return false;

  const layoutValue = extractLayout(remote);

  // 库里有布局：规整后覆盖缓存；与缓存不同才广播重画。
  if (layoutValue && typeof layoutValue === 'object') {
    const incoming = normalizeHidden(layoutValue);
    const incomingText = JSON.stringify(incoming);
    let cachedText: string | null = null;
    try {
      cachedText = localStorage.getItem(STORAGE_KEY);
    } catch {
      cachedText = null;
    }
    if (cachedText === incomingText) return false;
    try {
      localStorage.setItem(STORAGE_KEY, incomingText);
    } catch {
      /* 写不进缓存也仍然广播：本次会话按服务端那份渲染 */
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(LAYOUT_EVENT));
    }
    return true;
  }

  // 库里没存过（首次落库）：把本机缓存上行一次（老用户无感迁移）。
  lastLocalWriteAt = Date.now();
  const current = readLayout();
  const payload = { ...current, groups: defaultGroupsPlaceholder() };
  void pushRemote(payload).catch((err: unknown) => {
    console.warn('侧边栏布局首次上行失败:', err);
  });
  return false;
}

/** 兼容 `{layout}` 与 `{data:{layout}}` 两种外层形态。 */
function extractLayout(remote: unknown): unknown {
  if (!remote || typeof remote !== 'object') return null;
  const obj = remote as Record<string, unknown>;
  if ('layout' in obj) return obj.layout;
  const data = obj.data;
  if (data && typeof data === 'object' && 'layout' in (data as Record<string, unknown>)) {
    return (data as Record<string, unknown>).layout;
  }
  return null;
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
