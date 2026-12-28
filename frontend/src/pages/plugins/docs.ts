/**
 * 插件页骨架：rail 键、筛选/排序键、中文标签 —— **纯数据，无 react 依赖**。
 *
 * 口径照 Agent2API v3.7.4 插件页（plugins-rail.tsx / plugins-filter-bar.tsx /
 * plugins-toolbar.tsx）。标签一律中文原文当 key，由页面用 `t(labelKey)` 渲染；
 * 实际译文由 lead 在集成阶段用 `i18n-fill-missing.ts` 统一生成，施工员不手改
 * i18n JSON。
 *
 * 归属：本文件由 fe-architect 建（#2 骨架）；实现与扩充由 plugins-page（#3）接手。
 */

/** 六类 rail（顺序即左侧展示顺序；`error` 仅在计数 >0 时出现）。 */
export const PLUGIN_RAIL_KEYS = ['installed', 'updatable', 'error', 'providers', 'scheduled', 'collectors'] as const;
export type PluginRailKey = (typeof PLUGIN_RAIL_KEYS)[number];

export const PLUGIN_RAIL_LABEL: Record<PluginRailKey, string> = {
  installed: '已安装插件',
  updatable: '可更新插件',
  error: '启动异常',
  providers: '提供商插件',
  scheduled: '定时任务',
  collectors: '用量采集',
};

/** rail 的副标题（说明该视图的口径；照 A2A plugins-rail.tsx）。 */
export const PLUGIN_RAIL_HINT: Record<PluginRailKey, string> = {
  installed: '已安装并已接入的插件，按启用状态与运行情况展示。',
  updatable: '已安装且存在新版本可用的插件。',
  error: '启动失败、文件缺失或待更新的插件。',
  providers: '各上游 provider 的转发与账号实现，从官方、社区与自定义源浏览并按生态筛选。',
  scheduled: '可安装与已安装的定时任务插件。',
  collectors: '查看本地用量采集器目录、安装与运行器状态，并对已就绪的采集器执行预览或增量扫描。',
};

export function isPluginRailKey(value: unknown): value is PluginRailKey {
  return typeof value === 'string' && (PLUGIN_RAIL_KEYS as readonly string[]).includes(value);
}

/** 对齐 A2A normalizePluginRailKey：兼容 local-collectors / client-collectors 别名；未知值回退 providers。 */
export function normalizePluginRailKey(raw: string): PluginRailKey {
  if (raw === 'local-collectors' || raw === 'client-collectors') return 'collectors';
  if (isPluginRailKey(raw)) return raw;
  return 'providers';
}

/** 最近更新 / 默认排序 / 已安装优先 / 按下载量 / 按热门度 / 按名称（照 A2A plugins-toolbar.tsx）。 */
export const PLUGIN_SORT_KEYS = ['updated', 'default', 'installed-first', 'downloads', 'stars', 'name'] as const;
export type PluginSortKey = (typeof PLUGIN_SORT_KEYS)[number];

export const PLUGIN_SORT_LABEL: Record<PluginSortKey, string> = {
  updated: '最近更新',
  default: '默认排序',
  'installed-first': '已安装优先',
  downloads: '按下载量',
  stars: '按热门度',
  name: '按名称',
};

/** 生态分段（照 A2A ProviderEcosystemFilter；AIGX 用 a2a 代替 agent2api）。 */
export const PLUGIN_ECOSYSTEMS = ['all', 'a2a', 'magpie', 'custom'] as const;
export type PluginEcosystemFilter = (typeof PLUGIN_ECOSYSTEMS)[number];

export const PLUGIN_ECOSYSTEM_LABEL: Record<PluginEcosystemFilter, string> = {
  all: '全部来源',
  a2a: 'Agent2API',
  magpie: 'Magpie',
  custom: '自定义源',
};

/** 安装状态（照 A2A：全部/已安装/未安装/可更新；AIGX 额外支持“未知”以诚实表达安装状态未确认）。 */
export const PLUGIN_INSTALL_STATUSES = ['all', 'installed', 'missing', 'updatable', 'unknown'] as const;
export type PluginInstallStatusFilter = (typeof PLUGIN_INSTALL_STATUSES)[number];

export const PLUGIN_INSTALL_STATUS_LABEL: Record<PluginInstallStatusFilter, string> = {
  all: '全部状态',
  installed: '已安装',
  missing: '未安装',
  updatable: '可更新',
  unknown: '安装状态未确认',
};

/** 来源分级（照 A2A ProviderTier；AIGX 用“社区”代替 community）。 */
export const PLUGIN_TIERS = ['all', 'official', 'recommended', 'community'] as const;
export type PluginTierFilter = (typeof PLUGIN_TIERS)[number];

export const PLUGIN_TIER_LABEL: Record<PluginTierFilter, string> = {
  all: '全部分级',
  official: '官方',
  recommended: '推荐',
  community: '社区',
};

/** 视图模式：卡片 / 列表（落 localStorage）。 */
export const PLUGIN_VIEW_MODES = ['cards', 'list'] as const;
export type PluginViewMode = (typeof PLUGIN_VIEW_MODES)[number];

export const PLUGIN_VIEW_MODE_STORAGE_KEY = 'aigx-plugins-view-mode';

/** 稳定的中文 locale 比较（避免不同运行环境 ICU 差异导致排序不确定）。 */
export function comparePluginName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
