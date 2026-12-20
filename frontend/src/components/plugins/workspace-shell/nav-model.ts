/**
 * 插件工作区的导航模型（纯数据 + 纯函数，无 React 依赖，便于单测）。
 *
 * 路由约定：
 *   /plugin-workspace                      工作区首页（面板 home）
 *   /plugin-workspace/:rail                六类 rail（installed/updatable/error/providers/scheduled/collectors）
 *   /plugin-workspace/sources              插件源面板
 *   /plugin-workspace/file-inspect         文件与离线检查面板
 *   /plugin-workspace/settings             运行与设置面板
 *   /plugin-workspace/notes                发布说明面板
 *
 * 文案一律用中文原文作为 i18n key；tsx 里通过 t(item.labelKey) 渲染。
 * 本文件里的字面量 key 必须同步登记在 zh.json / en.json / zh-Hant.json。
 */
import { MAINTENANCE_SETTINGS_PATH } from '../../../lib/settings-navigation';
import type { WorkspacePanelId, WorkspaceRailKey } from './types';

export const WORKSPACE_BASE_PATH = '/plugin-workspace';

export const WORKSPACE_RAIL_KEYS: readonly WorkspaceRailKey[] = [
  'installed',
  'updatable',
  'error',
  'providers',
  'scheduled',
  'collectors',
];

/** rail → 实际渲染的面板（updatable/error 复用已安装面板的对应视图）。 */
export const RAIL_TO_PANEL: Record<WorkspaceRailKey, WorkspacePanelId> = {
  installed: 'installed',
  updatable: 'installed',
  error: 'installed',
  providers: 'providers',
  scheduled: 'scheduled',
  collectors: 'collectors',
};

/** 工作区独立面板路由（segment → 面板 id）。 */
export const PANEL_ROUTE_SEGMENTS: Partial<Record<WorkspacePanelId, string>> = {
  sources: 'sources',
  'file-inspect': 'file-inspect',
  settings: 'settings',
  notes: 'notes',
};

export type WorkspaceRailMeta = {
  key: WorkspaceRailKey;
  labelKey: string;
  hintKey: string;
  /** 后端是否有真实数据源支撑；false 时在 rail 上明确标注不可用。 */
  available: boolean;
};

export const WORKSPACE_RAILS: readonly WorkspaceRailMeta[] = [
  {
    key: 'installed',
    labelKey: '已安装插件',
    hintKey: '汇总安装记录中有已安装版本的插件；配置状态不代表运行健康。',
    available: true,
  },
  {
    key: 'updatable',
    labelKey: '可更新插件',
    hintKey: '后端 updatable 字段为真的已启用插件（同源且已校验的新版本候选）。',
    available: true,
  },
  {
    key: 'error',
    labelKey: '启动异常',
    hintKey: 'AIGX 后端未提供插件启动健康/诊断接口，无法列出启动异常。',
    available: false,
  },
  {
    key: 'providers',
    labelKey: '提供商插件',
    hintKey: '各插件源目录与上游发现中的提供商插件条目。',
    available: true,
  },
  {
    key: 'scheduled',
    labelKey: '定时任务',
    hintKey: '任务实例与任务插件（/api/task-plugins、/api/task-jobs）。',
    available: true,
  },
  {
    key: 'collectors',
    labelKey: '用量采集',
    hintKey: 'local_collector 目录条目；AIGX 无本机/服务器采集运行接口。',
    available: false,
  },
];

export type WorkspacePanelLink = {
  id: WorkspacePanelId;
  path: string;
  labelKey: string;
  hintKey: string;
};

/** 工作区内部面板入口（子导航第一组）。 */
export const WORKSPACE_PANEL_LINKS: readonly WorkspacePanelLink[] = [
  {
    id: 'home',
    path: WORKSPACE_BASE_PATH,
    labelKey: '工作区首页',
    hintKey: '六类 rail 汇总与各管理面板入口。',
  },
  {
    id: 'sources',
    path: `${WORKSPACE_BASE_PATH}/sources`,
    labelKey: '插件源',
    hintKey: '管理自定义 HTTPS 插件源、目录快照与签名校验。',
  },
  {
    id: 'file-inspect',
    path: `${WORKSPACE_BASE_PATH}/file-inspect`,
    labelKey: '文件与离线检查',
    hintKey: '检查本地插件包与离线回执；当前版本不支持本地落盘安装。',
  },
  {
    id: 'settings',
    path: `${WORKSPACE_BASE_PATH}/settings`,
    labelKey: '运行与设置',
    hintKey: '运行容量、插件源与相关系统设置入口。',
  },
  {
    id: 'notes',
    path: `${WORKSPACE_BASE_PATH}/notes`,
    labelKey: '发布说明',
    hintKey: '目录契约未提供发布说明；此面板如实说明不可用。',
  },
];

export type WorkspaceExternalPageGroup = 'pages' | 'related';

export type WorkspaceExternalPage = {
  path: string;
  labelKey: string;
  hintKey: string;
  /** 子导航第二组「插件页面」（核心四页）/ 第三组「关联配置」（账号、签到、模型、维护）。 */
  group: WorkspaceExternalPageGroup;
};

/** AIGX 已存在的真实插件相关页面（子导航核心页 + 关联配置，全部是可达入口）。 */
export const WORKSPACE_EXTERNAL_PAGES: readonly WorkspaceExternalPage[] = [
  {
    path: '/plugin-center',
    labelKey: '插件总览',
    hintKey: '插件源、安装记录、账号、签到与模型草稿的只读总览。',
    group: 'pages',
  },
  {
    path: '/plugin-installations',
    labelKey: '插件安装管理',
    hintKey: '插件源、目录条目、校验预览、批准、启停、升级与回滚。',
    group: 'pages',
  },
  {
    path: '/plugin-tasks',
    labelKey: '插件定时任务',
    hintKey: '任务插件与定时任务实例（创建、执行、运行记录）。',
    group: 'pages',
  },
  {
    path: '/plugin-compatibility',
    labelKey: '兼容矩阵',
    hintKey: '逐原包版本的兼容性、验证证据与阻塞原因。',
    group: 'pages',
  },
  {
    path: '/channels?tab=provider-accounts',
    labelKey: '插件账号',
    hintKey: '插件提供商账号的登录、续期、停用与撤销。',
    group: 'related',
  },
  {
    path: '/channels?tab=plugin-accounts',
    labelKey: '插件账号预登记与模型审核',
    hintKey: '离线预登记、模型目录同步与审核发布。',
    group: 'related',
  },
  {
    path: '/channels/checkins',
    labelKey: '上游签到',
    hintKey: '上游插件签到计划、历史与批量执行。',
    group: 'related',
  },
  {
    path: '/routing?tab=plugins',
    labelKey: '路由网络（插件）',
    hintKey: '插件模型路由、预演、发布快照与回滚。',
    group: 'related',
  },
  {
    path: '/model-manage',
    labelKey: '模型管理',
    hintKey: '原生模型目录、插件模型草稿与价格。',
    group: 'related',
  },
  {
    path: MAINTENANCE_SETTINGS_PATH,
    labelKey: '插件目录维护',
    hintKey: '插件目录快照与自动检查（系统设置 → 维护）。',
    group: 'related',
  },
];

/** 子导航分组标签（中文原文即 i18n key）。 */
export const WORKSPACE_EXTERNAL_GROUP_LABELS: Record<WorkspaceExternalPageGroup, string> = {
  pages: '插件页面',
  related: '关联配置',
};

export type WorkspaceUnavailableFeature = {
  labelKey: string;
  reasonKey: string;
};

/**
 * A2A 有、但 AIGX 后端当前不提供的能力。
 * 这些入口只以「当前不可用 + 原因」呈现，不渲染成链接或按钮，避免死链与假操作。
 */
export const WORKSPACE_UNAVAILABLE_FEATURES: readonly WorkspaceUnavailableFeature[] = [
  {
    labelKey: '本机/客户端用量采集',
    reasonKey: '后端未提供 /api/local-collectors 与 /api/client-collectors 运行接口。',
  },
  {
    labelKey: 'Bun 运行环境',
    reasonKey: '后端未提供 /api/plugins/scripts/runtime* 接口。',
  },
  {
    labelKey: '脚本插件运行时（npm / GitHub / Magpie 安装）',
    reasonKey: '后端未提供 /api/plugins/scripts/* 安装与启停接口。',
  },
  {
    labelKey: '第三方 WASM 控制器',
    reasonKey: '后端未提供 /api/plugins/third-party/* 接口。',
  },
  {
    labelKey: '启动诊断',
    reasonKey: '后端未提供插件启动阶段、耗时与重试接口。',
  },
  {
    labelKey: '本地文件落盘安装',
    reasonKey: '后端未提供 /api/plugins/install；仅支持包检查与目录条目安装。',
  },
  {
    labelKey: '在线地址安装（GitHub / npm / 本机路径）',
    reasonKey: '后端未提供在线地址解析与安装接口。',
  },
  {
    labelKey: '发布说明 / 更新日志',
    reasonKey: '当前目录契约不含发布说明字段。',
  },
  {
    labelKey: '检查计划与自动更新',
    reasonKey: '后端未提供 /api/plugins/settings；自动升级未启用。',
  },
  {
    labelKey: '提供商逐个启停',
    reasonKey: '安装记录不含提供商级启停字段。',
  },
  {
    labelKey: '包管理面板（ZCode 验证码池 / Cline 伪装头）',
    reasonKey: '后端未提供对应包管理接口。',
  },
  {
    labelKey: '插件申报动态菜单',
    reasonKey: '后端未提供插件 UI 申报与托管接口。',
  },
];

export function isWorkspaceRailKey(value: unknown): value is WorkspaceRailKey {
  return typeof value === 'string' && (WORKSPACE_RAIL_KEYS as readonly string[]).includes(value);
}

export function workspaceRailPath(rail: WorkspaceRailKey): string {
  return `${WORKSPACE_BASE_PATH}/${rail}`;
}

export function workspacePanelPath(panel: WorkspacePanelId): string {
  if (panel === 'home') return WORKSPACE_BASE_PATH;
  const segment = PANEL_ROUTE_SEGMENTS[panel];
  if (segment) return `${WORKSPACE_BASE_PATH}/${segment}`;
  if (panel === 'installed' || panel === 'providers' || panel === 'scheduled' || panel === 'collectors') {
    return workspaceRailPath(panel);
  }
  return WORKSPACE_BASE_PATH;
}

export type ResolvedWorkspaceRoute =
  | { kind: 'home' }
  | { kind: 'rail'; rail: WorkspaceRailKey; panel: WorkspacePanelId }
  | { kind: 'panel'; panel: WorkspacePanelId }
  | { kind: 'unknown' };

/** 把 `/plugin-workspace/:rail?` 的路由段解析成 rail / 面板 / 首页 / 未知。 */
export function resolveWorkspaceRoute(segment: string | undefined): ResolvedWorkspaceRoute {
  const value = (segment ?? '').trim();
  if (!value) return { kind: 'home' };
  if (isWorkspaceRailKey(value)) {
    return { kind: 'rail', rail: value, panel: RAIL_TO_PANEL[value] };
  }
  for (const [panel, panelSegment] of Object.entries(PANEL_ROUTE_SEGMENTS)) {
    if (panelSegment === value) return { kind: 'panel', panel: panel as WorkspacePanelId };
  }
  return { kind: 'unknown' };
}

/** 当前路由下应高亮的面板 id（用于子导航 aria-current 之外的辅助标记）。 */
export function activePanelOf(resolved: ResolvedWorkspaceRoute): WorkspacePanelId {
  if (resolved.kind === 'rail') return resolved.panel;
  if (resolved.kind === 'panel') return resolved.panel;
  return 'home';
}

/** 当前路由下选中的 rail（面板路由保持 installed 作为默认 rail 上下文）。 */
export function activeRailOf(resolved: ResolvedWorkspaceRoute): WorkspaceRailKey {
  return resolved.kind === 'rail' ? resolved.rail : 'installed';
}

/** rail 是否由后端真实数据支撑（用于展示「不可用」标记）。 */
export function railAvailable(rail: WorkspaceRailKey): boolean {
  return WORKSPACE_RAILS.find(item => item.key === rail)?.available ?? false;
}
